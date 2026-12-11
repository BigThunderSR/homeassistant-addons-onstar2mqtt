const logger = require('./logger');
const { redactIfEnabled } = require('./redact');

// GM returns "Active", "ACTIVE" and "NotActive"; a substring match would also count "NotActive".
const isActivePlan = plan => String(plan?.status ?? '').toLowerCase() === 'active';

// onstarjs2 returns { data: { vehicleDetails: { recallInfo } } } with no .response wrapper.
function getRecallPayload(res) {
    const payload = res?.response || res;
    return Array.isArray(payload?.data?.vehicleDetails?.recallInfo) ? payload : null;
}

/**
 * Dynamically log all fields of an API response object.
 * Automatically handles primitives, arrays, and nested objects so that
 * new/removed API fields are logged without code changes.
 *
 * @param {string} header  - Banner label, e.g. "WARRANTY INFO"
 * @param {object} data    - The object whose keys should be logged
 * @param {object} [opts]  - Optional overrides
 * @param {string} [opts.arrayKey]  - Key within `data` holding the primary
 *                                     array to enumerate (items logged individually)
 * @param {string} [opts.itemLabel] - Label prefix for each array item, e.g. "Warranty"
 */
const logResponseData = (header, data, opts = {}) => {
    const border = '='.repeat(header.length + 6);
    logger.info(`=== ${header} ===`);
    if (!data || typeof data !== 'object') {
        logger.info('(no data)');
        logger.info(border);
        return;
    }
    // Fields are flattened into strings below, so LOG_REDACT's key-based masking must run first.
    data = redactIfEnabled(data);
    for (const [key, value] of Object.entries(data)) {
        if (opts.arrayKey && key === opts.arrayKey) continue; // logged separately below
        if (value === null || value === undefined) {
            logger.info(`${key}: N/A`);
        } else if (Array.isArray(value)) {
            logger.info(`${key}: (${value.length} items)`);
            logger.debug(`${key}: ${JSON.stringify(value)}`);
        } else if (typeof value === 'object') {
            const json = JSON.stringify(value);
            if (json.length <= 200) {
                logger.info(`${key}: ${json}`);
            } else {
                logger.info(`${key}: (${Object.keys(value).length} keys)`);
                logger.debug(`${key}: ${json}`);
            }
        } else {
            logger.info(`${key}: ${value}`);
        }
    }
    if (opts.arrayKey && Array.isArray(data[opts.arrayKey])) {
        const arr = data[opts.arrayKey];
        const label = opts.itemLabel || opts.arrayKey;
        logger.info(`${opts.arrayKey}: (${arr.length} items)`);
        arr.forEach((item, i) => {
            if (typeof item === 'object' && item !== null) {
                const summary = Object.entries(item)
                    .map(([k, v]) => {
                        if (v === null || v === undefined) return `${k}: N/A`;
                        if (Array.isArray(v)) return `${k}: [${v.join(', ')}]`;
                        if (typeof v === 'object') return `${k}: (object)`;
                        return `${k}: ${v}`;
                    })
                    .join(' | ');
                logger.info(`  ${label} ${i + 1}: ${summary}`);
            } else {
                logger.info(`  ${label} ${i + 1}: ${item}`);
            }
        });
    }
    logger.info(border);
};

module.exports = {
    isActivePlan,
    getRecallPayload,
    logResponseData,
};
