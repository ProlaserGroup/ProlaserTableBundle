<?php

namespace Kilik\TableBundle\Services;

use Doctrine\ORM\Query;
use Doctrine\ORM\QueryBuilder;
use Doctrine\ORM\Tools\Pagination\Paginator;
use Kilik\TableBundle\Components\Filter;
use Kilik\TableBundle\Components\Table;
use Kilik\TableBundle\Components\TableInterface;
use Symfony\Component\Cache\Adapter\ApcuAdapter;
use Symfony\Component\Cache\Adapter\NullAdapter;
use Symfony\Component\Form\FormFactoryInterface;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Contracts\Cache\CacheInterface;
use Symfony\Contracts\Cache\ItemInterface;
use Twig\Environment;

class CustomSAPTableService extends TableService
{
    public const TOTAL_PREFIX = 'TOTAL_';

    // $cache in the parent TableService is private, so it's not usable from here even though
    // this class extends it - own copy of the same "kilik_table" pool/mechanism, kept below.
    private CacheInterface $totalRowsCache;

    private function getTotalRowsCache(): CacheInterface
    {
        if (!isset($this->totalRowsCache)) {
            $this->totalRowsCache = ApcuAdapter::isSupported() ? new ApcuAdapter('kilik_table', 30) : new NullAdapter();
        }

        return $this->totalRowsCache;
    }

    /**
     * @ inherit
     * @param Environment $twig
     * @param FormFactoryInterface $formFactory
     */
    public function __construct(
        Environment $twig,
        FormFactoryInterface $formFactory)
    {
        parent::__construct($twig, $formFactory);
    }

    /**
     * @param Table        $table
     * @param Request      $request
     * @param QueryBuilder $queryBuilder
     */
    private function addSearch(Table $table, Request $request, QueryBuilder $queryBuilder)
    {
        $queryParams = $request->query->all($table->getFormId()) ?: $request->request->all($table->getFormId()) ?: [];

        foreach ($table->getAllFilters() as $filter) {
            if (!isset($queryParams[$filter->getName()])) {
                continue;
            }

            // Multiple inputs
            if (is_array($queryParams[$filter->getName()])) {
                $searchParamRaw = array_map('trim', $queryParams[$filter->getName()]);

                if (is_callable($filter->getQueryPartBuilder())) {
                    $callback = $filter->getQueryPartBuilder();
                    $callback($filter, $table, $queryBuilder, $searchParamRaw);
                }

                continue;
            }

            $searchParamRaw = trim($queryParams[$filter->getName()]);

            // query build callback
            if (is_callable($filter->getQueryPartBuilder())) {
                $callback = $filter->getQueryPartBuilder();
                $callback($filter, $table, $queryBuilder, $searchParamRaw);
                continue;
            }

            list($operator, $searchParam) = $filter->getOperatorAndValue($searchParamRaw);

            if ('' === (string)$searchParam) {
                continue;
            }

            list($searchOperator, $formattedSearch) = $filter->getFormattedInput($operator, $searchParam);

            // depending on operator
            switch ($searchOperator) {
                case Filter::TYPE_GREATER:
                case Filter::TYPE_GREATER_OR_EQUAL:
                case Filter::TYPE_LESS:
                case Filter::TYPE_LESS_OR_EQUAL:
                case Filter::TYPE_NOT_EQUAL:
                $sql = $this->buildMultiFieldSql($filter, "%s {$searchOperator} :filter_" . $filter->getName());
                    $queryBuilder->setParameter('filter_'.$filter->getName(), $formattedSearch);
                    break;
                case Filter::TYPE_EQUAL_STRICT:
                    $sql = $this->buildMultiFieldSql($filter, '%s = :filter_' . $filter->getName());
                    $queryBuilder->setParameter('filter_'.$filter->getName(), $formattedSearch);
                    break;
                case Filter::TYPE_EQUAL:
                    $sql = $this->buildMultiFieldSql($filter, "%s like :filter_" . $filter->getName() . " ESCAPE '\\'");
                    $queryBuilder->setParameter('filter_' . $filter->getName(), $this->escapeLikeValue($formattedSearch));
                    break;
                case Filter::TYPE_NOT_LIKE:
                    $sql = $this->buildMultiFieldSql($filter, "%s not like :filter_" . $filter->getName() . " ESCAPE '\\'");
                    $queryBuilder->setParameter('filter_' . $filter->getName(), '%' . $this->escapeLikeValue($formattedSearch) . '%');
                    break;
                case Filter::TYPE_NULL:
                    $sql = $this->buildMultiFieldSql($filter, '%s IS NULL');
                    break;
                case Filter::TYPE_NOT_NULL:
                    $sql = $this->buildMultiFieldSql($filter, '%s IS NOT NULL');
                    break;
                case Filter::TYPE_IN:
                    $sql = $this->buildMultiFieldSql($filter, '%s IN (:filter_' . $filter->getName() . ')');
                    // $formattedSearch is like 'new,cancelled'
                    $values = is_array($formattedSearch) ? $formattedSearch : explode(',', $formattedSearch);
                    $queryBuilder->setParameter('filter_'.$filter->getName(), $values);
                    break;
                case Filter::TYPE_NOT_IN:
                    $sql = $this->buildMultiFieldSql($filter, '%s NOT IN (:filter_' . $filter->getName() . ')');
                    // $formattedSearch is like 'new,cancelled'
                    $values = is_array($formattedSearch) ? $formattedSearch : explode(',', $formattedSearch);
                    $queryBuilder->setParameter('filter_'.$filter->getName(), $values);
                    break;
                // when filtering on 'description LIKE WORDS "house red blue"'
                // results are: description LIKE '%house%' AND
                case Filter::TYPE_LIKE_WORDS_AND:
                case Filter::TYPE_LIKE_WORDS_OR:
                    $binaryOperator =  Filter::TYPE_LIKE_WORDS_OR == $searchOperator ? 'OR' : 'AND';
                    $words = \array_filter(\array_map('trim', explode(' ', \trim($formattedSearch))));

                    if (empty($words)) {
                        break;
                    }

                    $sql = '(';

                    foreach ($words as $i => $word) {
                        if ($i > 0) {
                            $sql .= ' '.$binaryOperator.' '; // AND / OR
                        }

                        $termKey = 'filter_'.$filter->getName().'_t'.$i;
                        $sql .= $filter->getField() . " like :" . $termKey . " ESCAPE '\\'";
                        $queryBuilder->setParameter($termKey, '%' . $this->escapeLikeValue($word) . '%');
                    }

                    $sql .= ')';
                    break;
                default:
                case Filter::TYPE_LIKE:
                $sql = $this->buildMultiFieldSql($filter, "%s like :filter_" . $filter->getName() . " ESCAPE '\\'", $queryBuilder, $formattedSearch);

                // integer-typed fields may have replaced the LIKE placeholder with their own parameter
                if ($sql && preg_match('/:filter_' . preg_quote($filter->getName(), '/') . '\b/', $sql)) {
                    $queryBuilder->setParameter('filter_' . $filter->getName(), '%' . $this->escapeLikeValue($formattedSearch) . '%');
                }

                    break;
            }

            if (!$sql) {
                continue;
            }

            $filter->getHaving() ? $queryBuilder->andHaving($sql) : $queryBuilder->andWhere($sql);
        }
    }

    /**
     * Set total rows count without filters.
     * Result is cached for 30 seconds keyed on the table id + base DQL, mirroring
     * Kilik\TableBundle\Services\TableService::setTotalRows() - this override had lost that
     * cache, forcing a full COUNT query (join/group-by included) on every AJAX request
     * (pagination, sort, filter change).
     *
     * @param Table $table
     */
    protected function setTotalRows(Table $table)
    {
        $qb = $table->getQueryBuilder();
        $identifiers = $table->getIdentifierFieldNames();

        $cacheKey = 'tbl_total_' . md5($table->getId() . $qb->getDQL());

        $count = $this->getTotalRowsCache()->get($cacheKey, function (ItemInterface $item) use ($qb, $identifiers) {
            $item->expiresAfter(30);
            return $this->countRows(clone $qb, $identifiers);
        });

        $table->setTotalRows($count);
    }

    /**
     * Set total rows count with filters.
     *
     * @param Table   $table
     * @param Request $request
     */
    private function setFilteredRows(Table $table, Request $request)
    {
        $qb = $table->getQueryBuilder();
        $qbfr = clone $qb;
        $this->addSearch($table, $request, $qbfr);

        $identifiers = $table->getIdentifierFieldNames();
        $count = $this->countRows($qbfr, $identifiers);

        $table->setFilteredRows($count);
    }

    /**
     * {@inheritdoc}
     */
    public function getRows(TableInterface $table, Request $request, $paginate = true, $getObjects = true): array
    {
        $table->setRowsPerPage($request->request->get('rowsPerPage') ?? $request->query->get('rowsPerPage') ?? 10);
        $table->setPage($request->request->get('page') ?? $request->query->get('page') ?? 1);

        foreach ($request->query->all('hiddenColumns') ?: $request->request->all('hiddenColumns') as $hiddenColumnName => $notUsed) {
            $column = $table->getColumnByName($hiddenColumnName);

            if (!is_null($column)) {
                $column->setHidden(true);
            }
        }

        $qb = $table->getQueryBuilder();

        if ($paginate) {
            // @todo: had possibility to define custom count queries
            $this->setTotalRows($table);
            $this->setFilteredRows($table, $request);

            // Optional per-table SELECT narrowing for the page-of-rows query only, set via
            // Table::addCustomOption('narrowSelectFields', 'alias.field, ...'). Applied here,
            // after the total/filtered counts above: Doctrine's Paginator (used by countRows())
            // requires the query to select the whole root entity to resolve its identifier via
            // ResultSetMapping, so narrowing the SELECT any earlier breaks counting with "Not
            // all identifier properties can be found in the ResultSetMapping". Safe to narrow
            // past this point since only ordering/pagination/addSearch (WHERE clauses) remain,
            // none of which depend on the SELECT list.
            $narrowSelectFields = $table->getOptions()['narrowSelectFields'] ?? null;

            if ($narrowSelectFields) {
                $qb->select($narrowSelectFields);
            }

            // compute last page and floor curent page
            $table->setLastPage(ceil($table->getFilteredRows() / $table->getRowsPerPage()));

            if ($table->getPage() > $table->getLastPage()) {
                $table->setPage($table->getLastPage());
            }

            $qb->setMaxResults($table->getRowsPerPage());
            $qb->setFirstResult(($table->getPage() - 1) * $table->getRowsPerPage());
        }

        // add filters
        $this->addSearch($table, $request, $qb);

        // handle ordering
        $queryParams = $request->query->all($table->getFormId()) ?: $request->request->all($table->getFormId()) ?: [];

        if (isset($queryParams['sortColumn']) && $queryParams['sortColumn'] != '') {
            $column = $table->getColumnByName($queryParams['sortColumn']);

            // if column exists
            if (!is_null($column)) {
                if (!is_null($column->getSort())) {
                    $qb->resetDQLPart('orderBy');

                    if (isset($queryParams['sortReverse'])) {
                        $sortReverse = $queryParams['sortReverse'];
                    } else {
                        $sortReverse = false;
                    }

                    foreach ($column->getAutoSort($sortReverse) as $sortField => $sortOrder) {
                        $qb->addOrderBy($sortField, $sortOrder);
                    }
                }
            }
        } elseif (!empty($table->getOptions()['defaultSortColumn'])) {
            $column = $table->getColumnByName($table->getOptions()['defaultSortColumn']);

            if (!is_null($column) && !is_null($column->getSort())) {
                $qb->resetDQLPart('orderBy');

                foreach ($column->getAutoSort($table->getOptions()['defaultSortReverse'] ?? false) as $sortField => $sortOrder) {
                    $qb->addOrderBy($sortField, $sortOrder);
                }
            }
        }

        $identifier = !empty($table->getIdentifierFieldNames()) ? $table->getIdentifierFieldNames() : 'id';

        // force a final ordering by id
        if('id' === $identifier) {
            $qb->addOrderBy($table->getAlias().'.'.$identifier, 'ASC');
        }

        if ($table->haveTotalColumns()) {
            $totalQueryBuilder = clone ($qb);
            $totalQueryBuilder->setMaxResults(null)->setFirstResult(null);

            foreach ($table->getColumns() as $column) {
                if ($column->isUseTotal()) {
                    $totalQueryBuilder->addSelect('SUM('.$column->getFilter()->getField(). ') AS ' . self::TOTAL_PREFIX.$column->getName());
                }
            }

            $totalResults = $totalQueryBuilder->getQuery()->getResult()[0] ?? [];

            foreach ($table->getColumns() as $column) {
                $totalColumnResultName = self::TOTAL_PREFIX.$column->getName();

                if ($column->isUseTotal()) {
                    $callback = $column->getDisplayCallback();

                    if (!is_null($callback)) {
                        if (!is_callable($callback)) {
                            throw new \Exception('displayCallback is not callable');
                        }

                        $column->setTotal($callback($totalResults[$totalColumnResultName]) ?? 0);
                    } else {
                        $column->setTotal($totalResults[$totalColumnResultName] ?? 0);
                    }
                }
            }
        }

        $query = $qb->getQuery();

        // if we need to get objects, LEGACY mode
        if ($getObjects && $table->getEntityLoaderMode() == $table::ENTITY_LOADER_LEGACY) {
            if (!is_null($qb->getDQLPart('groupBy'))) {
                // results as objects
                $objects = [];

                foreach ($query->getResult(Query::HYDRATE_OBJECT) as $object) {
                    if (is_object($object)) {
                        $index = is_int($object->getId()) ? $object->getId() : (string) $object->getId();
                        $objects[$index] = $object;
                    } // when results are mixed with objects and scalar
                    elseif (isset($object[0]) && is_object($object[0])) {
                        $index = is_int($object[0]->getId()) ? $object[0]->getId() : (string) $object[0]->getId();
                        $objects[$index] = $object[0];
                    }
                }
            }
        }

        $rows = $query->getResult(Query::HYDRATE_SCALAR);

        // if we need to get objects
        if ($getObjects && in_array($table->getEntityLoaderMode(), [$table::ENTITY_LOADER_REPOSITORY, $table::ENTITY_LOADER_CALLBACK])) {
            // create entities identifiers list from scalar rows
            $identifiers = [];

            // results as scalar
            foreach ($rows as $row) {
                // add row identifier to array
                $identifiers[] = $row[$table->getAlias().'_'.$identifier];
            }

            // if at least one identifier should be used to load entities
            if (count($identifiers) > 0) {

                // loaded entities
                $entities = $this->loadRowsById($table, $identifiers);

                // associate objects to rows
                if (count($entities) > 0) {
                    foreach ($rows as &$row) {
                        $row['object'] = null;

                        foreach ($entities as $entity) {
                            if ($row[$table->getAlias().'_'.$identifier] == $entity->getId()) {
                                $row['object'] = $entity;
                                break;
                            }
                        }
                    }
                }
            }
        }

        // if we need to get objects (legacy mode)
        if ($getObjects && $table->getEntityLoaderMode() == $table::ENTITY_LOADER_LEGACY) {
            // results as scalar
            foreach ($rows as &$row) {
                $index = is_int($row[$table->getAlias().'_'.$identifier])
                    ? $row[$table->getAlias().'_'.$identifier]
                    : (string) $row[$table->getAlias().'_'.$identifier];

                if (isset($objects[$index])) {
                    $row['object'] = $objects[$index];
                }
            }
        }

        return $rows;
    }

    /**
     * @inheritdoc
     */
    public function loadRowsById(TableInterface $table, $identifiers): mixed
    {
        $entities = [];

        // if we need to use repository name
        if ($table->getEntityLoaderMode() == $table::ENTITY_LOADER_REPOSITORY) {
            // if repository name is missing
            if (!$table->getEntityLoaderRepository()) {
                throw new \InvalidArgumentException('entity loader repository name is missing for ENTITY_LOADER_REPOSITORY mode');
            }

            // load entities from identifiers
            $loaderQueryBuilder = $table->getQueryBuilder()
                ->getEntityManager()
                ->getRepository($table->getEntityLoaderRepository())
                ->createQueryBuilder('e')
                ->select('e')
                ->where('e.id IN (:identifiers)')
                ->setParameter('identifiers', $identifiers);

            $entities = $loaderQueryBuilder->getQuery()->getResult();
        } elseif ($table->getEntityLoaderMode() == $table::ENTITY_LOADER_CALLBACK) {
            // if repository callback is missing
            if (!is_callable($table->getEntityLoaderCallback())) {
                throw new \InvalidArgumentException('entity loader callback is missing or not callable for ENTITY_LOADER_CALLBACK mode');
            }

            // else, load entities from callback method
            $callback = $table->getEntityLoaderCallback();
            $entities = $callback($identifiers);
        } else {
            throw new \InvalidArgumentException('unsupported entity loader mode');
        }

        return $entities;
    }

    /**
     * @param QueryBuilder $qb
     * @param string|null  $identifiers
     *
     * @return float|int
     * @throws \Doctrine\ORM\NoResultException
     * @throws \Doctrine\ORM\NonUniqueResultException
     */
    protected function countRows(QueryBuilder $qb, ?string $identifiers = null)
    {
        switch (true) {
            case $qb->getQuery()->hasHint(Query::HINT_CUSTOM_OUTPUT_WALKER) && is_null($identifiers):
                $em = $qb->getEntityManager();
                $sql = $qb->getQuery()->getSQL();
                $rsm = new Query\ResultSetMapping();
                $rsm->addScalarResult('dctrn_count', 'count');
                $nativeQuery = $em->createNativeQuery(sprintf('SELECT COUNT(*) AS dctrn_count FROM (%s) AS dctrn_table', $sql), $rsm);

                foreach ($qb->getParameters() as $item) {
                    $nativeQuery->setParameter($item->getName(), $item->getValue(), $item->getType());
                }

                return (int) $nativeQuery->getSingleScalarResult();
            default:
                $paginatorFiltered = new Paginator($qb->getQuery());

                return $paginatorFiltered->count();
        }
    }
}
