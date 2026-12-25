(function (root) {
  function filterBins(items, query, getCode = item => typeof item === 'string' ? item : item?.binCode || item?.value || '') {
    const search = String(query || '').trim().toLocaleUpperCase();
    const sort = (bins) => bins.sort((left, right) => String(getCode(left)).localeCompare(String(getCode(right)), undefined, {
      numeric: true,
      sensitivity: 'base'
    }));
    if (!search) return sort([...items]);
    const matches = [...items].filter(item => String(getCode(item)).toLocaleUpperCase().includes(search));
    const exact = matches.filter(item => String(getCode(item)).toLocaleUpperCase() === search);
    return sort(exact.length ? exact : matches);
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = filterBins;
  if (root) root.DAKSH_BIN_TRANSFER_SEARCH = { filterBins };
})(typeof window !== 'undefined' ? window : globalThis);
