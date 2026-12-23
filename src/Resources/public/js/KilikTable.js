/**
 * @param string id : div id (to diplay table)
 * @param string path : path to refresh table
 * @param array : options
 */
function KilikTable(id, path, options) {
    this.id = id;
    this.path = path;
    this.rowsPerPage = 10;
    this.defaultSort = [];
    this.defaultSortColumn = "";
    this.defaultSortReverse = false;
    this.page = 1;
    this.totalRows = 0;
    this.totalFilteredRows = 0;
    this.sortColumn = "";
    this.sortReverse = false;
    // true only once the user clicked a column header: the default sort must not be saved as a user choice
    this.sortChosenByUser = false;
    // delay after a key pressed before reload (ms)
    this.askForReloadDelay = 250;
    this.askForReloadTimer = null;
    // signature of the form state at the last reload, used to skip redundant
    // filter-triggered reloads (see askForReload)
    this.lastReloadSignature = null;

    // Nouvelles propriétés pour le rechargement automatique
    this.autoReloadOnVisibility = false; // Activate/disable auto-reload on window focus
    this.autoReloadTimeout = 300000; // Default delay for auto-reload (5 minutes)
    this.lastReloadTime = Date.now(); // Last reload timestamp
    this.visibilityChangeHandler = null; // Reference to the visibility change event handler

    // Live refresh: silent reload every liveRefreshInterval ms (0 = disabled) while the user isn't working on the table
    this.liveRefreshInterval = 0;
    this.liveRefreshIdleDelay = 10000; // No live refresh until this long after the last interaction with the table
    this.liveRefreshTimer = null;
    this.liveXhr = null;
    this.lastInteractionTime = 0;
    this.lastTableBody = null;
    // "Actualisé le ... à ..." next to the refresh button: null = only on live tables (liveRefreshInterval > 0)
    this.showLastRefresh = null;

    // apply styles on sorted columns
    this.sortColumnClassSortable = "glyphicon-sort";
    this.sortColumnClassSorted = "glyphicon-sort-by-alphabet";
    this.sortColumnClassSortedReverse = "glyphicon-sort-by-alphabet-alt";

    this.hiddenColumns = [];
    this.defaultHiddenColumns = [];
    this.skipLoadFromLocalStorage = false;
    this.skipLoadFilterFromLocalStorage = false;

    this.xhr = false;

    // small hack to prevent safari bug in private mode
    if (typeof localStorage === 'object') {
        try {
            localStorage.setItem('localStorage', 1);
            localStorage.removeItem('localStorage');
        } catch (e) {
            Storage.prototype._setItem = Storage.prototype.setItem;
            Storage.prototype.setItem = function () {
            };
        }
    }

    this.applyOptions = function (options) {
        var allowedOptions = [
            "sortColumnClassSortable",
            "sortColumnClassSorted",
            "sortColumnClassSortedReverse",
            "askForReloadDelay",
            "rowsPerPage",
            "defaultSort",
            "defaultSortColumn",
            "defaultSortReverse",
            "defaultHiddenColumns",
            "skipLoadFromLocalStorage",
            "skipLoadFilterFromLocalStorage",
            "autoReloadOnVisibility",
            "autoReloadTimeout",
            "liveRefreshInterval",
            "showLastRefresh"
        ]

        for (optionKey in options) {
            if (allowedOptions.indexOf(optionKey) !== -1) {
                this[optionKey] = options[optionKey];
            }
        }
    }

    this.applyOptions(options);

    this.init = function () {
        var table = this;
        var $table = $("#" + this.id);
        var $buttonCheckAll = $('#kilik_' + table.id + '_mass_check');
        var $buttonClearFilters = $('.btn-clear-filters');

        $table.trigger('kilik:init:start', [table]);

        // bouton pour forcer une actualisation
        // NB: not scoped to $table.find() because this button lives in the panel
        // toolbar, outside the <table id="{{ table.id }}"> element itself (same
        // reason "#..._rows_per_page" below is bound via the global $() too).
        $("#" + id + "_submit").click(function () {
            table.doReload();
        });

        // bouton pour vider les filtres
        $buttonClearFilters.click(function () {
            $('#btnGroupDropFilter').addClass("d-none");
            table.clearFilters();
        });

        // boutons pour la pagination
        // bouton début
        $table.find("#" + id + "_pagination_start").click(function () {
            table.page = 1;
            table.doReload();
        });
        // bouton précedent
        $table.find("#" + id + "_pagination_previous").click(function () {
            if (table.page > 1) {
                table.page--;
            }

            table.doReload();
        });
        // bouton suivant
        $table.find("#" + id + "_pagination_next").click(function () {
            table.page++;
            table.doReload();
        });
        // bouton fin
        $table.find("#" + id + "_pagination_end").click(function () {
            table.page = table.lastPage;
            table.doReload();
        });

        var $form = $("form[name='" + this.getFormName() + "']");
        // highlight the filled filters right away, without waiting for the reload to come back
        $form.find(".refreshOnKeyup, .refreshOnChange").on("input change", function () {
            table.updateFilledFilters();
        });
        // "✕" button in the text filters to clear them in one click (shown by CSS when the filter is filled)
        $form.find("input.refreshOnKeyup").filter("[type=text], [type=search], :not([type])").each(function () {
            var $input = $(this);
            var $clear = $('<button type="button" class="kt-filter-clear" tabindex="-1" aria-label="clear">✕</button>');
            $input.parent().addClass("kt-filter-clearable").append($clear);
            $clear.on("click", function () {
                $input.val("").trigger("change").trigger("focus");
            });
        });
        this.updateFilledFilters();
        // filtering
        $form.find(".refreshOnChange").change(function () {
            table.askForReload();
        });
        $form.find(".refreshOnKeyup").keyup(function () {
            // delayed reload
            table.askForReload();
        }).keydown(function (e) {
            // prevent reload on press enter (for configuration dropdown)
            if (e.keyCode === 13) {
                return false;
            }
        });

        // force reload (on click)
        $form.find(".refreshOnClick").click(function () {
            table.doReload();
        });

        // ordering binding
        $table.find(".columnSortable").click(function (event) {
            event.preventDefault();
            var a = $(this);
            var sortColumn = a.attr("data-sort-column");

            // if same column, inverse order
            if (sortColumn === table.sortColumn) {
                table.sortReverse = !table.sortReverse;
            } else {
                table.sortColumn = sortColumn;
                table.sortReverse = false;
            }

            table.sortChosenByUser = true;
            $("input[name='" + table.getFormName() + "\[sortColumn\]']").val(table.sortColumn);
            $("input[name='" + table.getFormName() + "\[sortReverse\]']").val(table.sortReverse ? 1 : 0);
            table.applyColumnSort();
            table.doReload();
        });

        // selectable rows per page
        $("#" + id + "_rows_per_page").change(function () {
            table.rowsPerPage = this.value;
            table.doReload();
        });

        // load previous filters

        if (!table.skipLoadFromLocalStorage) {
            this.loadFromLocalStorage();
        }

        // apply default sort when no sort is active
        if (table.sortColumn === "" && table.defaultSortColumn !== "") {
            table.sortColumn = table.defaultSortColumn;
            table.sortReverse = table.defaultSortReverse;
        }

        // always synced: the hidden inputs may have been restored from localStorage with a sort that was ignored
        $("input[name='" + table.getFormName() + "[sortColumn]']").val(table.sortColumn);
        $("input[name='" + table.getFormName() + "[sortReverse]']").val(table.sortReverse ? 1 : 0);

        // update sorted columns
        this.applyColumnSort();

        // apply hide columns form
        this.applyHideColumnsForm();

        // we load the first time
        this.doReload();

        $buttonCheckAll.on('click', function () {
            table.checkAll($(this).prop('checked'));
        });

        // enable the "Action" button as soon as a row is checked
        $table.on('change', '[name="kilik_' + table.id + '_selected[]"]', function () {
            table.updateMassActionsState();
        });

        // init auto-reload
        this.initAutoReload();

        // init live refresh (opt-in through the liveRefreshInterval option)
        this.initLiveRefresh();

        $table.trigger('kilik:init:end', [table]);
    };

    /**
     * Apply column sorting
     */
    this.applyColumnSort = function () {
        var table = this;
        // update icons sort order
        $("#" + this.id).find(".columnSortableIcon").each(function () {
            var pColumn = $(this);
            var pSortColumn = pColumn.parent().attr("data-sort-column");
            pColumn.removeClass(table.sortColumnClassSorted);
            pColumn.removeClass(table.sortColumnClassSortedReverse);
            pColumn.removeClass(table.sortColumnClassSortable);

            // remove sorted, but keep sortable
            if (pSortColumn !== table.sortColumn) {
                pColumn.addClass(table.sortColumnClassSortable);
            } else {
                if (table.sortReverse) {
                    pColumn.addClass(table.sortColumnClassSortedReverse);
                } else {
                    pColumn.addClass(table.sortColumnClassSorted);
                }
            }
        });
    }

    /**
     * Pre - check hidden columns form
     */
    this.applyHideColumnsForm = function () {
        var table = this;
        var $table = $("#" + id);
        var input = $("*[data-setup='" + id + "']:input");

        // check all columns
        input.prop("checked", true);

        // uncheck hidden columns
        for (key in this.hiddenColumns) {
            var hiddenColumn = this.hiddenColumns[key];
            $("*[data-column='" + hiddenColumn + "'][data-setup='" + id + "']:input").prop("checked", false);

            // hide column name and filter
            $table.find("th[data-column='" + hiddenColumn + "']").hide();
            $table.find("td[data-column='" + hiddenColumn + "']").hide();
        }

        // bind change
        input.change(function () {
            var input = $(this);
            var checked = input.prop("checked");
            var name = input.attr("data-column");

            // if hidding
            if (checked) {
                table.hiddenColumns.splice($.inArray(name, table.hiddenColumns), 1);
            } else {
                table.hiddenColumns.push(name);
                // when hidding column, disable filters on hidden columns
                $table.find("input[data-column='" + name + "']").val("");
                $table.find("select[data-column='" + name + "'] option").removeAttr("selected");
            }

            // reload (before hide or show columns names)
            table.doReload();

            // if checked, column is not hidden
            if (checked) {
                $table.find("th[data-column='" + name + "']").show();
                $table.find("td[data-column='" + name + "']").show();
            } else {
                $table.find("th[data-column='" + name + "']").hide();
                $table.find("td[data-column='" + name + "']").hide();
            }

        });
    }


    /**
     * Get form name
     *
     * @returns String
     */
    this.getFormName = function () {
        return id + "_form";
    }

    /**
     * Get Local Storage item name
     *
     * @returns String
     */
    this.getLocalStorageName = function () {
        return "kilik_table_" + id;
    }

    /**
     * Save filters and sorts to localStorage
     */
    this.saveToLocalStorage = function () {
        var options = {
            "rowsPerPage": this.rowsPerPage,
            "page": this.page,
            "sortColumn": this.sortChosenByUser ? this.sortColumn : "",
            "sortReverse": this.sortChosenByUser ? this.sortReverse : false,
            "sortChosenByUser": this.sortChosenByUser,
            "filters": $("form[name=" + this.getFormName() + "]").serializeArray().reduce(function (obj, item) {
                obj[item.name] = $('[name="'+item.name+'"]').val();
                return obj;
            }, {}),
            "hiddenColumns": this.hiddenColumns,
        };
        localStorage.setItem(this.getLocalStorageName(), JSON.stringify(options));
    }

    /**
     * Load filters and sorts from localStorage
     */
    this.loadFromLocalStorage = function () {
        var options = $.parseJSON(localStorage.getItem(this.getLocalStorageName()));

        if (options) {
            // clear all checkbox
            $("form[name='" + this.getFormName() + "']").find("checkbox").removeProp("checked");
            this.page = options.page;
            this.rowsPerPage = options.rowsPerPage;

            // Sorts saved without this flag (older versions) may be a default sort saved as if chosen: ignored
            if (options.sortChosenByUser) {
                // The column may have been removed from the table since: the server would then sort by id, oldest rows
                // first, without any sorted column shown. Back to the first page of the default sort instead
                if ($("#" + id).find("[data-sort-column='" + options.sortColumn + "']").length > 0) {
                    this.sortColumn = options.sortColumn;
                    this.sortReverse = options.sortReverse;
                    this.sortChosenByUser = true;
                } else {
                    this.page = 1;
                }
            }

            if (!this.skipLoadFilterFromLocalStorage) {
                $("form[name='" + this.getFormName() + "'] [name]").each(function (index, elem) {
                    var name = $(elem).attr("name");
                    var value = options.filters[name];

                    if (value === ""){
                        return;
                    }

                    var multiple = $(elem).attr('multiple');

                    switch (true){
                        case $(elem).is(":checkbox"):
                        case $(elem).is(":radio"):
                            $("input[name='" + name + "'][value='" + value + "']").prop("checked", true);
                            break;
                        case $(elem).is("select") && !multiple:
                            $("select[name='" + name + "'] option[value='"+value+"']").prop('selected', true);
                            break;
                        case $(elem).is("select") && multiple:
                            value.forEach((val) => {
                                $("select[name='" + name + "'] option[value='"+val+"']").prop('selected', true);
                            });
                            break;
                        default:
                            $(elem).val(value);
                            break;
                    }
                });
            }

            if (typeof options.hiddenColumns === "undefined") {
                this.hiddenColumns = [];
            } else {
                this.hiddenColumns = options.hiddenColumns;
            }

        } else {
            this.hiddenColumns = this.defaultHiddenColumns;
        }

        $("#" + id + "_rows_per_page option[value='" + this.rowsPerPage + "']").prop("selected", true);
    }

    /**
     * Count enabled filters
     *
     * @returns int
     */
    /**
     * Flag the filled filter fields with the "table-filter-filled" class (highlighted by the theme and
     * counted by countEnabledFilters). Only visible filter fields count: hidden inputs (_token, sortColumn,
     * defaultSort...) are always filled and would make the "clear filters" button permanently visible
     * (and get wiped by clearFilters()).
     */
    this.updateFilledFilters = function () {
        $("form[name='" + this.getFormName() + "'] [name]").each(function (index, elem) {
            if (!$(elem).is(":checkbox") && !$(elem).is(":radio") && !$(elem).is("[type=hidden]")) {
                $(elem).toggleClass('table-filter-filled', $(elem).val() !== '');
            }
        });
    }

    this.countEnabledFilters = function () {
        var enabledFilters = 0;
        var tableFilters = $('#' + id).find('.table-filter-filled');

        tableFilters.each(function () {
            var element = $(this);

            if ((element.is('input') && element.val() !== '') || (element.is('select') && element.prop('selectedIndex') !== 0)) {
                enabledFilters++;
            }
        });
        return enabledFilters;
    }

    /**
     * Clear all filters
     */
    this.clearFilters = function () {
        var tableFilters = $('#' + id).find('.table-filter-filled');

        tableFilters.each(function () {
            var element = $(this);

            if (element.is('input')) {
                element.val('');
            } else if (element.is('select')) {
                element.prop('selectedIndex', 0);
            }
        });

        this.doReload();
    }

    /**
     * Callback before ask for reload
     */
    this.beforeAskForReload = function () {
        // could be overridden
    }

    /**
     * Build a signature of the current form state (filters, page, rows per page,
     * hidden columns) to detect whether a reload would actually change anything.
     *
     * @returns String
     */
    this.getReloadSignature = function () {
        // Ignore the row-selection checkboxes: toggling one must not count as a
        // filter change, otherwise checking a row would trigger a reload that
        // wipes the very selection the user just made.
        var selectedName = "kilik_" + id + "_selected[]";
        var massCheckName = "kilik_" + id + "_mass_check";
        var data = $("form[name=" + id + "_form]").serializeArray().filter(function (item) {
            return item.name !== selectedName && item.name !== massCheckName;
        });
        data.push({"name": "page", "value": this.page});
        data.push({"name": "rowsPerPage", "value": this.rowsPerPage});

        for (key in this.hiddenColumns) {
            data.push({"name": "hiddenColumns[" + this.hiddenColumns[key] + "]", "value": 1});
        }

        return JSON.stringify(data);
    }

    /**
     * Ask for reload, until timeout
     */
    this.askForReload = function () {
        var table = this;

        // callback
        table.beforeAskForReload();

        if (this.askForReloadTimer) {
            clearTimeout(table.askForReloadTimer);
        }

        // reload planned
        this.askForReloadTimer = setTimeout(function () {
            // Skip a redundant reload when the filter state is unchanged since
            // the last one. A text filter carries both refreshOnKeyup and
            // refreshOnChange, so after the keyup reload its "change" event
            // (fired on blur, e.g. when the user then clicks a row checkbox)
            // would trigger a pointless refresh that wipes the row selection.
            if (table.getReloadSignature() === table.lastReloadSignature) {
                return;
            }

            table.doReload();
        }, table.askForReloadDelay);

        // callback
        table.afterAskForReload();
    }

    /**
     * Callback after ask for reload
     */
    this.afterAskForReload = function () {
        // could be overridden
    }

    /**
     * Callback before reload
     */
    this.beforeReload = function () {
        // could be overridden
    }

    /**
     * Show placeholders in the table body
     */
    this.showPlaceholders = function () {
        const tbody = document.getElementById(this.id + '_body');
        const placeholderTemplate = document.getElementById(this.id + '_placeholder_template');

        // Check if template exists
        if (placeholderTemplate === null) {
            console.warn('Placeholder template not found');
            return;
        }

        // Clear existing content
        tbody.innerHTML = '';

        // Get the HTML for a single placeholder cell
        const singlePlaceholderHtml = placeholderTemplate.innerHTML;

        // Calculate total columns (including mass actions column if present)
        const totalColumn = this.getTotalColumnCount();

        // Check if there's a mass actions column
        const table = document.getElementById(this.id);
        const firstHeaderCell = table.querySelector('thead tr:first-child th:first-child');
        const hasMassActions = firstHeaderCell && (
            firstHeaderCell.classList.contains('mass-action') ||
            firstHeaderCell.querySelector('input[type="checkbox"]') !== null
        );

        // Create placeholder rows
        let placeholderRows = '';

        for (let i = 0; i < this.rowsPerPage; i++) {
            placeholderRows += '<tr class="placeholder-row">';

            for (let j = 0; j < totalColumn; j++) {
                if (j === 0 && hasMassActions) {
                    // First column = mass actions: disabled checkbox
                    placeholderRows += '<td><input type="checkbox" disabled></td>';
                } else {
                    // Other columns: normal placeholder
                    placeholderRows += '<td>' + singlePlaceholderHtml + '</td>';
                }
            }

            placeholderRows += '</tr>';
        }

        // Insert placeholder rows into tbody
        tbody.innerHTML = placeholderRows;
    };
    /**
     * Hide placeholders from the table body
     */
    this.hidePlaceholders = function () {
        const tbody = document.getElementById(this.id + '_body');
        const placeholderRows = tbody.querySelectorAll('.placeholder-row');

        // Delete all placeholder rows
        placeholderRows.forEach(row => row.remove());
    };

    /**
     * Get total column count (including mass actions column if present)
     */
    this.getTotalColumnCount = function () {
        const $table = $("#" + this.id);
        return $table.find('thead tr:first th').length;
    };

    /**
     * Reload list from the server side
     */
    this.doReload = function () {
        var table = this;
        this.lastReloadSignature = this.getReloadSignature();
        this.showPlaceholders();
        var postData = this.getReloadPostData();

        // save data to localstorage
        table.saveToLocalStorage();

        // callback
        table.beforeReload();

        if (this.xhr) {
            this.xhr.abort();
        }

        // An explicit reload wins over a pending live refresh
        if (this.liveXhr) {
            this.liveXhr.abort();
        }

        // and send the query
        this.xhr = $.post(this.path, postData,
            function (dataRaw) {
                table.applyReloadData($.parseJSON(dataRaw));
            }
        ).done(function (dataRaw) {
            table.afterApplyReloadData(dataRaw);
            table.hidePlaceholders();
        }).fail(function (jqXHR, textStatus, errorThrown) {
            // Only remove placeholders if it's not an abort (to avoid hiding them when a new request starts)
            if (textStatus !== 'abort') {
                table.hidePlaceholders();
            }
        });
    };

    /**
     * Form data of a reload: filters, sort, page, rows per page and hidden columns
     */
    this.getReloadPostData = function () {
        var postData = $("form[name=" + id + "_form]").serializeArray();
        postData.push({"name": "page", "value": this.page,});
        postData.push({"name": "rowsPerPage", "value": this.rowsPerPage,});

        for (var key in this.hiddenColumns) {
            postData.push({"name": "hiddenColumns[" + this.hiddenColumns[key] + "]", "value": 1,});
        }

        return postData;
    };

    /**
     * Puts the server response of a reload in the page
     */
    this.applyReloadData = function (data) {
        var table = this;
        $("#" + id + "_body").html(data.tableBody);
        $("#" + id + "_foot").html(data.tableFoot);
        $("#" + id + "_stats").html(data.tableStats);
        $("#" + id + "_pagination").html(data.tablePagination);
        table.totalRows = data.totalRows;
        table.totalFilteredRows = data.filteredRows;
        table.page = data.page;
        table.lastPage = data.lastPage;
        table.lastTableBody = data.tableBody;

        // rebind click on pagination buttons
        $("#" + id + "_pagination .tablePaginationButton").click(function (event) {
            event.preventDefault();
            var button = $(this);
            table.page = button.attr("data-table-page");
            table.doReload();
        });
        table.updateFilledFilters();
    };

    /**
     * Callbacks run once a reload response is in the page (mass actions, afterReload, kilik:reload:end event)
     */
    this.afterApplyReloadData = function (dataRaw) {
        this.initMassActions();
        this.updateLastReloadTime();
        this.afterReload(dataRaw);
        $("#" + id).trigger('kilik:reload:end', [this]);
    };

    // ── Live refresh ─────────────────────────────────────────────────────────

    /**
     * Silent periodic reload of the current page of the table (filters, sort and page kept): no placeholders, nothing
     * redrawn when the rows didn't change, changed rows briefly highlighted. Skipped while the user works on the table
     * (row checked, filter being typed, dropdown or modal open, recent click or key press) so nothing moves under them.
     */
    this.initLiveRefresh = function () {
        var table = this;

        if (!this.liveRefreshInterval || this.liveRefreshInterval <= 0 || this.liveRefreshTimer) {
            return;
        }

        var markInteraction = function (event) {
            if (table.isTableElement(event.target)) {
                table.lastInteractionTime = Date.now();
            }
        };
        document.addEventListener('pointerdown', markInteraction, true);
        document.addEventListener('keydown', markInteraction, true);

        this.liveRefreshTimer = setInterval(function () {
            table.liveRefresh();
        }, this.liveRefreshInterval);

        // Back on the tab after a while: refresh at once rather than at the next tick
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && Date.now() - table.lastReloadTime > table.liveRefreshInterval) {
                table.liveRefresh();
            }
        });

        $("#" + id + "_submit")
            .addClass('kilik-live')
            .attr('title', 'Actualisation automatique toutes les ' + Math.round(this.liveRefreshInterval / 1000)
                + ' s (cliquer pour actualiser maintenant)');
    };

    /** Whether an element belongs to the table, its toolbar or its filters form */
    this.isTableElement = function (element) {
        if (!element || !element.closest) {
            return false;
        }

        return element.closest('#' + id) !== null
            || element.closest('form[name=' + id + '_form]') !== null
            || element.closest('#' + id + '_container') !== null;
    };

    this.isIdleForLiveRefresh = function () {
        var $table = $('#' + this.id);
        var active = document.activeElement;

        if (document.hidden) {
            return false;
        }

        if ((this.xhr && this.xhr.readyState !== 4) || (this.liveXhr && this.liveXhr.readyState !== 4)) {
            return false;
        }

        if (Date.now() - this.lastInteractionTime < this.liveRefreshIdleDelay) {
            return false;
        }

        if ($('[name="kilik_' + this.id + '_selected[]"]:checked', $table).length > 0) {
            return false;
        }

        if (active && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName) && this.isTableElement(active)) {
            return false;
        }

        if ($('.dropdown-menu.show', $table).length > 0 || $('.modal.show').length > 0) {
            return false;
        }

        // Filters changed but not applied yet: the user is still typing them
        if (this.getReloadSignature() !== this.lastReloadSignature) {
            return false;
        }

        return true;
    };

    this.liveRefresh = function () {
        var table = this;

        if (!this.isIdleForLiveRefresh()) {
            return;
        }

        var startedAt = Date.now();
        this.liveXhr = $.post(this.path, this.getReloadPostData(), function (dataRaw) {
            var data = $.parseJSON(dataRaw);

            // The user started working on the table meanwhile, or nothing changed: leave the page as it is
            if (table.lastInteractionTime > startedAt || !table.isIdleForLiveRefreshApply()) {
                return;
            }

            table.updateLastReloadTime();

            if (data.tableBody === table.lastTableBody) {
                return;
            }

            var previousRows = table.getRowSignatures();
            table.applyReloadData(data);
            table.afterApplyReloadData(dataRaw);
            table.highlightChangedRows(previousRows);
        });
    };

    /** Same checks as before the request, minus the pending request itself */
    this.isIdleForLiveRefreshApply = function () {
        var liveXhr = this.liveXhr;
        this.liveXhr = null;
        var idle = this.isIdleForLiveRefresh();
        this.liveXhr = liveXhr;

        return idle;
    };

    this.getRowSignatures = function () {
        var signatures = {};
        $("#" + id + "_body > tr").each(function () {
            signatures[$(this).text().replace(/\s+/g, ' ').trim()] = true;
        });

        return signatures;
    };

    this.highlightChangedRows = function (previousRows) {
        $("#" + id + "_body > tr").each(function () {
            var signature = $(this).text().replace(/\s+/g, ' ').trim();

            if (!previousRows[signature]) {
                $(this).addClass('kilik-row-live-updated');
            }
        });
    };

    /**
     * Initializes the auto-reload functionality for the application or module.
     * This function sets up the necessary configuration and logic to enable automatic
     * reloading of data, components, or the entire application based on specified criteria.
     *
     * Key functionalities may include:
     * - Setting up timers or intervals for periodic reloads.
     * - Listening for specific events or triggers that require a reload.
     * - Ensuring minimal disruption to user experience during the reload process.
     *
     * This method should be invoked during the setup phase or when auto-reload functionality
     * needs to be activated.
     */
    this.initAutoReload = function () {
        var table = this;

        if (!this.autoReloadOnVisibility) {
            return;
        }

        // Save the last reload time
        this.lastReloadTime = Date.now();

        // Manage auto-reload on window focus
        this.visibilityChangeHandler = function () {
            if (!document.hidden) {
                // The page has become visible
                var now = Date.now();
                var timeSinceLastReload = now - table.lastReloadTime;

                if (timeSinceLastReload > table.autoReloadTimeout) {
                    table.doReload();
                }
            }
        };

        // Listen for visibility change events
        document.addEventListener('visibilitychange', this.visibilityChangeHandler);
    };

    /**
     * Stops the automatic reload functionality.
     *
     * This method is intended to halt any automatic content
     * or data refreshing mechanism that was previously enabled.
     * Once called, automatic reload cycles will no longer occur
     * unless manually restarted elsewhere in the program.
     */
    this.destroyAutoReload = function () {
        if (this.visibilityChangeHandler) {
            document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
            this.visibilityChangeHandler = null;
        }
    };

    /**
     * Updates the record of the last reload time.
     * This method sets the value indicating the most recent time the reload occurred.
     */
    this.updateLastReloadTime = function () {
        this.lastReloadTime = Date.now();
        this.renderLastRefresh();
    };

    /**
     * Date and time of the last data refresh (manual reload, or live refresh check even when nothing changed),
     * shown right after the refresh button
     */
    this.renderLastRefresh = function () {
        var shown = this.showLastRefresh === null ? this.liveRefreshInterval > 0 : this.showLastRefresh;

        if (!shown) {
            return;
        }

        var $label = $('#' + id + '_last_refresh');

        if ($label.length === 0) {
            var $button = $('#' + id + '_submit');

            if ($button.length === 0) {
                return;
            }

            $label = $('<span>', {
                id: id + '_last_refresh',
                'class': 'kilik-last-refresh',
                title: 'Date et heure de la dernière actualisation des données',
                'aria-live': 'polite',
            });
            $button.after($label);
        }

        var now = new Date(this.lastReloadTime);
        $label.text('Actualisé le ' + now.toLocaleDateString('fr-FR') + ' à ' + now.toLocaleTimeString('fr-FR'));
    };


    /**
     * Callback after reload
     *
     * @param dataRaw : request raw data
     */
    this.afterReload = function (dataRaw) {
        // could be overridden
        var nbFilters = this.countEnabledFilters();
        var filtersEnabled = $('#nbFilters');

        if (nbFilters > 0) {
            filtersEnabled.text(nbFilters);
            $('#btnGroupDropFilter').removeClass("d-none");
        } else {
            filtersEnabled.text("");
            $('#btnGroupDropFilter').addClass("d-none");
        }
    }

    /**
     * Initialize event for mass action
     */
    this.initMassActions = function () {
        var table = this;
        var $table = $('#' + table.id);
        var form = $('form[name=' + table.id + '_form]');
        var massActions = $('[data-mass-action]', $table);

        massActions.each(function () {
            var checkedRows = [], eventDetails, massActionName, action;

            massActionName = $(this).data('name');
            action = $(this).data('mass-action');

            $(this).off('click.kilikMassAction').on('click.kilikMassAction', function () {
                checkedRows = [];
                $('[name="kilik_' + table.id + '_selected[]"]').each(function () {
                    if ($(this).is(":checked")) {
                        checkedRows.push($(this).val());
                    }
                });

                if (action !== '') {
                    form.attr("action", action);
                    form.submit();
                } else {
                    eventDetails = {'checked': checkedRows, 'action': massActionName};
                    $table.trigger('kilik:massAction', [eventDetails]);
                }
            });
        });

        $('#kilik_' + table.id + '_mass_check').prop('checked', false);
        table.updateMassActionsState();
    };

    /**
     * Grey out the "Action" button (and the actions needing a selection) while no row is checked.
     * Items flagged data-mass-action-no-selection stay usable, so the button then remains clickable.
     * Only headers rendering a .mass-action-btn are handled, so overridden legacy markup is left untouched.
     */
    this.updateMassActionsState = function () {
        var $table = $('#' + this.id);
        var count = $('[name="kilik_' + this.id + '_selected[]"]:checked', $table).length;

        $('th.mass-action', $table).has('.mass-action-btn').each(function () {
            var $items = $('.dropdown-item', this);
            var hasFreeItems = $items.filter('[data-mass-action-no-selection]').length > 0;

            $items.not('[data-mass-action-no-selection]').toggleClass('disabled', count === 0);
            $('.mass-action-btn', this)
                .prop('disabled', count === 0 && !hasFreeItems)
                .toggleClass('has-selection', count > 0)
                .attr('title', count === 0 ? 'Cochez au moins une ligne pour accéder aux actions' : null);
            $('.mass-action-count', this).text(count).toggleClass('d-none', count === 0);
        });
    };

    /**
     * Check all items
     */
    this.checkAll = function (status) {
        var tableId = this.id;

        if (status === undefined) {
            status = true;
        }

        $('[name="kilik_' + tableId + '_selected[]"]').each(function () {
            $(this).prop('checked', status);
        });
        this.updateMassActionsState();
    }
}

/**
 * KilikTable (Based on Bootstrap 4 and FontAwesome)
 *
 * @param string id: div id (to diplay table)
 * @param string path : path to refresh table
 * @param array : options
 */

function KilikTableFA(id, path, options) {
    KilikTable.call(this, id, path, options)

    this.sortColumnClassSortable = "fa-sort";
    this.sortColumnClassSorted = "fa-sort-up";
    this.sortColumnClassSortedReverse = "fa-sort-down";

    this.applyOptions(options);
}
