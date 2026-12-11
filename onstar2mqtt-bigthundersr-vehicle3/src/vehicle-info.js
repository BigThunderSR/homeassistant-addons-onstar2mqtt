const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const getCacheDir = () => process.env.UNIT_CACHE_DIR || process.env.TOKEN_LOCATION || process.cwd();

const getVehicleInfoCacheFile = (vin, dir = getCacheDir()) => path.join(dir, `.vehicle_info_${vin}.json`);

const VEHICLE_INFO_ENV = { make: 'ONSTAR_VEHICLE_MAKE', model: 'ONSTAR_VEHICLE_MODEL', year: 'ONSTAR_VEHICLE_YEAR' };

const getConfiguredVehicleInfo = (env = process.env) => Object.fromEntries(
    Object.entries(VEHICLE_INFO_ENV)
        .map(([key, name]) => [key, env[name]?.trim()])
        .filter(([, value]) => value)
);

function saveVehicleInfo(vehicle, dir = getCacheDir()) {
    const file = getVehicleInfoCacheFile(vehicle.vin, dir);
    try {
        const { vin, make, model, year } = vehicle;
        fs.writeFileSync(file, JSON.stringify({ vin, make, model, year }, null, 2), 'utf8');
        logger.debug(`Saved vehicle info to ${file}`);
    } catch (error) {
        logger.warn(`Failed to save vehicle info to ${file}: ${error.message}`);
    }
}

function loadVehicleInfo(vin, dir = getCacheDir()) {
    const file = getVehicleInfoCacheFile(vin, dir);
    try {
        if (!fs.existsSync(file)) return null;
        const info = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (info?.vin?.toLowerCase() !== vin.toLowerCase()) return null;
        return { make: info.make, model: info.model, year: info.year };
    } catch (error) {
        logger.warn(`Failed to load vehicle info from ${file}: ${error.message}`);
        return null;
    }
}

// Only a 404/5xx from GM is recoverable; auth, VIN and network errors must stay fatal.
const isVehicleListUnavailable = error => {
    const status = error?.response?.status;
    return status === 404 || status >= 500;
};

// Same make/model/year as the vehicle list, from the separate vehicle-details endpoint (year is a number there, a string in the list).
async function fetchVehicleDetailsInfo(commands, vin) {
    try {
        const res = await commands.getVehicleDetails();
        const details = res?.data?.vehicleDetails || res?.response?.data?.vehicleDetails;
        const { make, model, year } = details || {};
        if (!make || !model || !year) return null;
        if (details.vin && details.vin.toUpperCase() !== vin.toUpperCase()) return null;
        return { make, model, year };
    } catch (error) {
        logger.warn(`getVehicleDetails fallback failed: ${error.message}`);
        return null;
    }
}

// Tracker name is Vehicle.toString() ("<year> <make> <model>"); its unique_id is derived from it, so it must round-trip exactly.
function parseTrackerConfig(payload, vin) {
    const name = payload?.name;
    if (typeof name !== 'string') return null;
    if (!String(payload.unique_id || '').toLowerCase().endsWith(`_device_tracker_${vin.toLowerCase()}`)) return null;
    const [year, make, ...rest] = name.split(' ');
    if (!year || !make || rest.length === 0) return null;
    return { year, make, model: rest.join(' ') };
}

// Sensor device block: manufacturer = make, model = "<year> <model>".
function parseSensorDeviceConfig(payload) {
    const device = payload?.device;
    if (typeof device?.manufacturer !== 'string' || typeof device?.model !== 'string') return null;
    const [year, ...rest] = device.model.split(' ');
    if (!year || rest.length === 0) return null;
    return { year, make: device.manufacturer, model: rest.join(' ') };
}

function readRetainedVehicleInfo(client, prefix, vin, timeoutMs = 3000) {
    const trackerTopic = `${prefix}/device_tracker/${vin}/config`;
    const sensorTopic = `${prefix}/sensor/${vin}/polling_status_message/config`;
    const found = {};

    return new Promise(resolve => {
        let timer;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            client.removeListener('message', onMessage);
            client.unsubscribe([trackerTopic, sensorTopic]);
            resolve(found.tracker || found.sensor || null);
        };
        const onMessage = (topic, message) => {
            let payload;
            try {
                payload = JSON.parse(message.toString());
            } catch {
                return;
            }
            if (topic === trackerTopic) {
                found.tracker = parseTrackerConfig(payload, vin);
                if (found.tracker) finish();
            } else if (topic === sensorTopic) {
                found.sensor = parseSensorDeviceConfig(payload);
            }
        };
        client.on('message', onMessage);
        timer = setTimeout(finish, timeoutMs);
        client.subscribe([trackerTopic, sensorTopic], err => {
            if (err) {
                logger.warn(`Failed to subscribe for retained vehicle info: ${err.message}`);
                finish();
            }
        });
    });
}

module.exports = {
    getVehicleInfoCacheFile,
    getConfiguredVehicleInfo,
    saveVehicleInfo,
    loadVehicleInfo,
    isVehicleListUnavailable,
    fetchVehicleDetailsInfo,
    parseTrackerConfig,
    parseSensorDeviceConfig,
    readRetainedVehicleInfo,
};
