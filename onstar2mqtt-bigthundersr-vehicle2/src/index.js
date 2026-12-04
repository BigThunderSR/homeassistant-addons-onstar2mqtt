const OnStar = require('onstarjs2').default;
const mqtt = require('mqtt');
const uuidv4 = require('uuid').v4;
const axios = require('axios');
const Vehicle = require('./vehicle');
const { Diagnostic, AdvancedDiagnostic, mergeState, getCachedState, isStateCacheEnabled } = require('./diagnostic');
const MQTT = require('./mqtt');
const Commands = require('./commands');
const logger = require('./logger');
const { normalizeError } = require('./error-utils');
const { buildSecrets, setSecrets, isEnabled: isRedactionEnabled, redactAlways } = require('./redact');
const { saveVehicleInfo, loadVehicleInfo, getConfiguredVehicleInfo, isVehicleListUnavailable, fetchVehicleDetailsInfo, readRetainedVehicleInfo } = require('./vehicle-info');
const fs = require('fs');
const path = require('path');
//const CircularJSON = require('circular-json');

let buttonConfigsPublished = '';
let refreshIntervalConfigPublished = '';
let cachedVehicleImageBase64 = null; // Cache the downloaded image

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

// Dump the raw diagnostics response from the "Dump Diagnostics" button.
// Always logs; also writes a file when ONSTAR_DIAGNOSTIC_DUMP is 'file' or 'both'.
// Redacted when forceRedact (the button default) or LOG_REDACT is set.
const dumpDiagnostics = (rawData, { forceRedact = false } = {}) => {
    if (rawData === null || rawData === undefined) {
        logger.warn('Diagnostics dump requested but no diagnostics data was available');
        return;
    }

    const mode = String(process.env.ONSTAR_DIAGNOSTIC_DUMP || 'log').toLowerCase();
    const toFile = ['file', 'both'].includes(mode);

    const redactActive = forceRedact || isRedactionEnabled();
    const payload = redactActive ? redactAlways(rawData) : rawData;
    const json = JSON.stringify(payload, null, 2);
    const suffix = redactActive ? ' (redacted)' : '';

    logger.info(`=== RAW DIAGNOSTICS RESPONSE${suffix} ===\n${json}\n=== END RAW DIAGNOSTICS RESPONSE ===`);
    if (toFile) {
        const dir = process.env.ONSTAR_DIAGNOSTIC_DUMP_DIR
            || process.env.UNIT_CACHE_DIR
            || process.env.TOKEN_LOCATION
            || process.cwd();
        const file = path.join(dir, `onstar-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
        try {
            fs.writeFileSync(file, json, 'utf8');
            logger.info(`Raw diagnostics response written to ${file}${suffix}`);
        } catch (error) {
            logger.warn(`Failed to write diagnostics dump to ${file}: ${error.message}`);
        }
    }
};

// In-memory tracking of diagnostic state for EV metrics updates
// Used when state cache is disabled to enable merging without overwriting
const diagnosticStateTracker = new Map();

const onstarConfig = {
    deviceId: process.env.ONSTAR_DEVICEID || uuidv4(),
    vin: process.env.ONSTAR_VIN,
    username: process.env.ONSTAR_USERNAME,
    password: process.env.ONSTAR_PASSWORD,
    onStarTOTP: process.env.ONSTAR_TOTP,
    onStarPin: process.env.ONSTAR_PIN,
    tokenLocation: process.env.TOKEN_LOCATION || '',
    checkRequestStatus: (process.env?.ONSTAR_SYNC ?? 'true') === 'true',
    refreshInterval: parseInt(process.env.ONSTAR_REFRESH) || (30 * 60 * 1000), // 30 min
    recallRefreshInterval: parseInt(process.env.ONSTAR_RECALL_REFRESH) || (7 * 24 * 60 * 60 * 1000), // 7 days default
    requestPollingIntervalSeconds: parseInt(process.env.ONSTAR_POLL_INTERVAL) || 6, // 6 sec default
    requestPollingTimeoutSeconds: parseInt(process.env.ONSTAR_POLL_TIMEOUT) || 90, // 60 sec default
    allowCommands: (process.env?.ONSTAR_ALLOW_COMMANDS ?? 'true') === 'true'
};

const onstarRequiredProperties = {
    vin: 'ONSTAR_VIN',
    username: 'ONSTAR_USERNAME',
    password: 'ONSTAR_PASSWORD',
    onStarTOTP: 'ONSTAR_TOTP',
    onStarPin: 'ONSTAR_PIN'
};

for (let prop in onstarRequiredProperties) {
    if (!onstarConfig[prop]) {
        throw new Error(`"${onstarRequiredProperties[prop]}" is not defined`);
    }
}

// Validate VIN
if (!/^[A-HJ-NPR-Z0-9]{17}$/i.test(onstarConfig.vin)) {
    throw new Error('Invalid VIN. Please check the value entered for VIN in ONSTAR_VIN.');
}

// Validate PIN
if (!/^\d{4}$/.test(onstarConfig.onStarPin)) {
    throw new Error('ONSTAR_PIN must be a 4-digit number');
}

if (process.env.LOG_LEVEL === 'debug') {
    logger.debug('OnStar Config:', { onstarConfig });
} else {
    logger.info('OnStar Config:', { onstarConfig: { ...onstarConfig, password: '********', onStarTOTP: '***************', onStarPin: '####' } });
}

const mqttConfig = {
    host: process.env.MQTT_HOST || 'localhost',
    username: process.env.MQTT_USERNAME,
    password: process.env.MQTT_PASSWORD,
    port: parseInt(process.env.MQTT_PORT) >= 0 ? parseInt(process.env.MQTT_PORT) : 1883,
    tls: process.env.MQTT_TLS === 'true',
    rejectUnauthorized: process.env.MQTT_REJECT_UNAUTHORIZED !== 'false',
    prefix: process.env.MQTT_PREFIX || 'homeassistant',
    namePrefix: process.env.MQTT_NAME_PREFIX || '',
    pollingStatusTopic: process.env.MQTT_ONSTAR_POLLING_STATUS_TOPIC,
    listAllSensorsTogether: process.env.MQTT_LIST_ALL_SENSORS_TOGETHER === 'true',
    ca: process.env.MQTT_CA_FILE ? [fs.readFileSync(process.env.MQTT_CA_FILE)] : undefined,
    cert: process.env.MQTT_CERT_FILE ? fs.readFileSync(process.env.MQTT_CERT_FILE) : undefined,
    key: process.env.MQTT_KEY_FILE ? fs.readFileSync(process.env.MQTT_KEY_FILE) : undefined,
};

const mqttRequiredProperties = {
    username: 'MQTT_USERNAME',
    password: 'MQTT_PASSWORD',
    //pollingStatusTopic: 'MQTT_ONSTAR_POLLING_STATUS_TOPIC'    # No longer mandatory
};

for (let prop in mqttRequiredProperties) {
    if (!mqttConfig[prop]) {
        throw new Error(`"${mqttRequiredProperties[prop]}" is not defined`);
    }
}

if (process.env.LOG_LEVEL === 'debug') {
    logger.debug('MQTT Config:', { mqttConfig });
} else {
    logger.info('MQTT Config:', { mqttConfig: { ...mqttConfig, password: '********', ca: undefined, cert: undefined, key: undefined } });
}

// Register secret values so LOG_REDACT can scrub them from all log output.
setSecrets(buildSecrets(onstarConfig, mqttConfig));
if (isRedactionEnabled()) {
    logger.info('Log redaction: ENABLED — PII is scrubbed from all log output (LOG_REDACT=true)');
}
const diagnosticDumpMode = String(process.env.ONSTAR_DIAGNOSTIC_DUMP || 'log').toLowerCase();
if (['file', 'both'].includes(diagnosticDumpMode)) {
    logger.info(`Dump Diagnostics button: dumps will also be written to file (ONSTAR_DIAGNOSTIC_DUMP=${diagnosticDumpMode})`);
}

const init = () => new Commands(OnStar.create(onstarConfig));

const getVehicles = async commands => {
    logger.info('Requesting vehicles');
    const vehiclesRes = await commands.getAccountVehicles();
    logger.info('Vehicle request status:', { status: vehiclesRes?.status });
    // DEBUG: Log the full response to see the actual structure
    logger.debug('Full vehicles response:', { vehiclesRes });
    // API CHANGE: New API format returns vehicles directly in data.vehicles array
    // Old path: response.data.vehicles.vehicle (nested structure)
    // New path: data.vehicles (direct array, no response wrapper in new API)
    const vehicles = (vehiclesRes?.data?.vehicles || vehiclesRes?.response?.data?.vehicles)?.map(
        v => new Vehicle(v)
    );
    logger.debug('Vehicle request response:', { vehicles: vehicles.map(v => v.toString()) });
    return vehicles;
}

const getCurrentVehicle = async commands => {
    let vehicles;
    try {
        vehicles = await getVehicles(commands);
    } catch (e) {
        if (!isVehicleListUnavailable(e)) {
            throw e;
        }
        logger.warn('Unable to retrieve account vehicles; continuing with configured VIN', { error: normalizeError(e) });
        // onstarjs2 and the GM vehicle list use the upper-case VIN; topics and device identifiers must match.
        const vin = onstarConfig.vin.toUpperCase();
        const details = await fetchVehicleDetailsInfo(commands, vin);
        if (details) {
            const vehicle = new Vehicle({ vin, ...details });
            logger.info(`Using vehicle info from getVehicleDetails: ${vehicle.toString()}`);
            saveVehicleInfo(vehicle);
            return vehicle;
        }
        const configured = getConfiguredVehicleInfo();
        if (Object.keys(configured).length) {
            logger.info('Using vehicle info from ONSTAR_VEHICLE_* settings', { configured });
        }
        const vehicle = new Vehicle({ vin, ...loadVehicleInfo(vin), ...configured });
        vehicle.needsRetainedInfo = !vehicle.make || !vehicle.model || !vehicle.year;
        return vehicle;
    }
    const currentVeh = vehicles.find(v => v.vin.toLowerCase() === onstarConfig.vin.toLowerCase());
    if (!currentVeh) {
        throw new Error(`Configured vehicle VIN ${onstarConfig.vin} not available in account vehicles`);
    }
    saveVehicleInfo(currentVeh);
    return currentVeh;
}

// Recover make/model/year from our own retained HA discovery configs so the device_tracker unique_id stays stable.
const restoreVehicleInfoFromMQTT = async (client, mqttHA) => {
    const vehicle = mqttHA.vehicle;
    const info = await readRetainedVehicleInfo(client, mqttHA.prefix, vehicle.vin);
    if (info) {
        saveVehicleInfo({ vin: vehicle.vin, ...info });
        Object.assign(vehicle, info, getConfiguredVehicleInfo());
        logger.info(`Restored vehicle info from retained MQTT discovery config: ${vehicle.toString()}`);
    } else {
        // Publishing without make/model/year would bake "undefined" into new entity IDs and the device_tracker unique_id.
        await publishAsync(client, mqttHA.getAvailabilityTopic(), 'false', { retain: true });
        client.end();
        throw new Error('Vehicle list is unavailable and no cached or retained vehicle info was found. '
            + 'Set ONSTAR_VEHICLE_MAKE, ONSTAR_VEHICLE_MODEL and ONSTAR_VEHICLE_YEAR to start without it.');
    }
    delete vehicle.needsRetainedInfo;
}

const connectMQTT = async availabilityTopic => {
    const url = `${mqttConfig.tls ? 'mqtts' : 'mqtt'}://${mqttConfig.host}:${mqttConfig.port}`;

    if (!mqttConfig.tls) {
        mqttConfig.ca = undefined;
        mqttConfig.cert = undefined;
        mqttConfig.key = undefined;
    }

    const config = {
        username: mqttConfig.username,
        password: mqttConfig.password,
        rejectUnauthorized: mqttConfig.rejectUnauthorized,
        ca: mqttConfig.ca,
        cert: mqttConfig.cert,
        key: mqttConfig.key,
        will: { topic: availabilityTopic, payload: 'false', retain: true }
    };
    logger.info('Connecting to MQTT:', { url, config: { username: config.username, rejectUnauthorized: config.rejectUnauthorized, will: config.will } });

    const client = await new Promise((resolve, reject) => {
        const mqttClient = mqtt.connect(url, config);
        
        // Set up persistent event handler for availability restoration on every (re)connect
        // Must be attached BEFORE the first connect event fires
        mqttClient.on('connect', () => {
            logger.info('MQTT connection established, publishing availability');
            mqttClient.publish(availabilityTopic, 'true', { retain: true });
            logger.debug('Published availability=true');
        });
        
        // Broker rejections (bad credentials etc.) carry a numeric CONNACK reason code and won't succeed on retry;
        // network errors have string codes and mqtt.js keeps retrying them, so wait for the broker.
        const onStartupError = (error) => {
            if (typeof error.code === 'number') {
                mqttClient.removeListener('error', onStartupError);
                logger.error('MQTT initial connection error:', error);
                reject(error);
                return;
            }
            logger.warn(`Waiting for MQTT broker at ${url}: ${error.message}`);
        };
        mqttClient.on('error', onStartupError);

        mqttClient.once('connect', () => {
            mqttClient.removeListener('error', onStartupError);
            logger.info('Connected to MQTT!');
            resolve(mqttClient);
        });
    });
    
    // Set up persistent error handler for runtime errors (after initial connection)
    client.on('error', (error) => {
        logger.error('MQTT runtime error:', error);
    });
    
    // Additional event handlers for connection lifecycle monitoring
    client.on('reconnect', () => {
        logger.info('MQTT client attempting to reconnect...');
    });
    
    client.on('close', () => {
        logger.warn('MQTT connection closed');
    });
    
    client.on('offline', () => {
        logger.warn('MQTT client is offline');
    });
    
    client.on('disconnect', (packet) => {
        logger.warn('MQTT client disconnected', { packet });
    });
    
    return client;
}

// Helper function to publish with Promise support and timeout (maintaining async-mqtt behavior)
const publishAsync = (client, topic, payload, options = {}) => {
    return new Promise((resolve, reject) => {
        const timeout = global.setTimeout(() => {
            reject(new Error('MQTT publish timeout'));
        }, 10000); // 10 second timeout
        
        client.publish(topic, payload, options, (error) => {
            global.clearTimeout(timeout);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        });
    });
};

const configureMQTT = async (commands, client, mqttHA) => {
    if (!onstarConfig.allowCommands)
        return;

    client.on('message', (topic, message) => {
        logger.debug(`Subscription message: ${topic, message}`);
        const { command, options } = JSON.parse(message);
        
        const cmd = commands[command];
        if (!cmd) {
            if (topic === mqttHA.getRefreshIntervalTopic()) {
                logger.info(`Processing refreshInterval`);
                return;
            } else {
                logger.error('Command not found', { command });
                return;
            }
        }

        const commandStatusTopic = [topic, '/', command, '/', 'state'].join('');

        const commandStatusSensorConfig = mqttHA.createCommandStatusSensorConfigPayload(command, mqttConfig.listAllSensorsTogether);
        logger.debug("Command Status Sensor Config:", commandStatusSensorConfig);
        const commandStatusSensorTimestampConfig = mqttHA.createCommandStatusSensorTimestampConfigPayload(command, mqttConfig.listAllSensorsTogether);
        logger.debug("Command Status Sensor Timestamp Config:", commandStatusSensorTimestampConfig);

        const commandFn = cmd.bind(commands);
        logger.debug(`List of const: Command: ${command}, cmd: ${cmd}, commandFn: ${commandFn.toString()}, options: ${options}`);
        if (command === 'diagnostics' || command === 'dumpDiagnostics') { // || command === 'enginerpm') {
            logger.warn('Command sent:', { command });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            (async () => {
                const states = new Map();
                logger.debug(`Options in command async block: ${options}`)
                let diagnosticItem;
                if (options) {
                    diagnosticItem = options.split(',');
                } else {
                    diagnosticItem = undefined;
                }
                logger.debug("Diagnostic Item:", diagnosticItem)
                const statsRes = await commands[command]({ diagnosticItem });
                logger.info('Diagnostic request status', { status: statsRes?.status });
                logger.info('Diagnostic response keys:', Object.keys(statsRes || {}));
                logger.info('Diagnostic response.data keys:', Object.keys(statsRes?.response?.data || {}));
                // Self-contained dump: only the Dump Diagnostics button dumps; the
                // existing diagnostics command is left untouched.
                if (command === 'dumpDiagnostics') {
                    const buttonRedact = String(process.env.ONSTAR_DUMP_BUTTON_REDACT ?? 'true').toLowerCase() !== 'false';
                    dumpDiagnostics(statsRes?.response?.data, { forceRedact: buttonRedact });
                }
                
                // API CHANGE: New API v3 format changes diagnostic response structure completely
                // Old path: response.data.commandResponse.body.diagnosticResponse (array)
                // New path: response.data.diagnostics (array within HealthStatusResponse object)
                // New structure has response.data as HealthStatusResponse with diagnostics array
                let diagnosticResponses = statsRes?.response?.data?.commandResponse?.body?.diagnosticResponse;
                
                // If old path doesn't exist, try new API v3 path
                if (!diagnosticResponses) {
                    diagnosticResponses = statsRes?.response?.data?.diagnostics;
                    logger.warn('Using API v3 path: response.data.diagnostics');
                } else {
                    logger.warn('Using API v2 path: response.data.commandResponse.body.diagnosticResponse');
                }
                
                logger.info('Diagnostic responses found:', Array.isArray(diagnosticResponses) ? diagnosticResponses.length : 'not an array');
                if (diagnosticResponses && Array.isArray(diagnosticResponses)) {
                    logger.warn('Diagnostic group names:', diagnosticResponses.map(d => d.name));
                }
                // Make sure the response is always an array
                const diagArray = Array.isArray(diagnosticResponses) ? diagnosticResponses : [diagnosticResponses];
                const stats = diagArray.map(
                    (d, index) => {
                        logger.debug('Diagnostic Array', { ...d, number: index + 1 });
                        const diag = new Diagnostic({ ...d, number: index + 1 });
                        logger.warn(`Diagnostic "${diag.name}" has ${diag.diagnosticElements.length} elements`);
                        return diag;
                    }
                );
                logger.debug('stats', stats);
                logger.debug('Diagnostic request response:', { stats: stats.map(s => s.toString()) });
                for (const s of stats) {
                    // configure once, then set or update states
                    for (const d of s.diagnosticElements) {
                        mqttHA.getConfigTopic(d);
                        mqttHA.getConfigPayload(s, d);
                    }
                    const topic = mqttHA.getStateTopic(s);
                    const payload = mqttHA.getStatePayload(s);
                    // Merge with cached state to preserve fields from previous updates
                    const mergedPayload = mergeState(topic, payload);
                    states.set(topic, mergedPayload);
                    // Also track in local Map for EV metrics updates (works regardless of cache setting)
                    diagnosticStateTracker.set(topic, mergedPayload);
                }
                const publishes = [];
                for (let [topic, state] of states) {
                    logger.info('Publishing message:', { topic, state });
                    publishes.push(
                        publishAsync(client, topic, JSON.stringify(state), { retain: true })
                    );
                }
                await Promise.all(publishes);
                // refactor the response handling for commands - Done!
                const completionTimestamp = new Date().toISOString();
                logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                logger.warn('Command completed:', { command });
                logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                client.publish(
                    commandStatusTopic,
                    JSON.stringify({
                        "command": {
                            "error": {
                                "message": "Completed Successfully",
                                "response": {
                                    "status": 0,
                                    "statusText": "Completed Successfully"
                                }
                            }
                        },
                        "completionTimestamp": completionTimestamp
                    }), { retain: true }
                );
            })()
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('Command Error!', { command, error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                })
        }
        else if (command === 'alert') {
            //const modifiedOptions = {
            //    action: 'action: ["' + options.action + '"]',
            //    delay: parseInt(options.delay) || 0, // handle invalid or missing delay
            //    duration: parseInt(options.duration) || 0, // handle invalid or missing duration
            //    override: 'override: ["' + options.override + '"]'
            //};

            let action, delay, duration, override;
            let actionArray = undefined;
            let overrideArray = undefined;

            if (!options) {
                action = undefined;
                delay = undefined;
                duration = undefined;
                override = undefined;
                logger.debug('Options is Undefined!')
                return;
            }
            else {
                action = options.action;
                logger.debug(`Action: ${action}`);
                delay = options.delay;
                logger.debug(`Delay: ${delay}`);
                duration = options.duration;
                logger.debug(`Duration: ${duration}`);
                override = options.override;
                logger.debug(`Override: ${override}`);
            }

            if (action === '' || action === undefined) {
                actionArray = undefined;
            } else {
                actionArray = action.split(',');
            }
            logger.debug(`Action Array: ${actionArray}`);

            if (override === '' || override === undefined) {
                overrideArray = undefined;
            } else {
                overrideArray = override.split(',');
            }
            logger.debug(`Override Array: ${overrideArray}`);

            let request = {
                action: actionArray || ["Flash", "Honk"],
                delay: delay || 0,
                duration: duration || 1,
                override: overrideArray || ["DoorOpen", "IgnitionOn"]
            }

            logger.warn('Command sent:', { command });
            //logger.debug(`Command sent: Command: ${ command }, ModifiedOptions: ${ modifiedOptions }`);

            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            //commandFn(modifiedOptions || {})
            logger.debug(`Command sent: Command: ${command}, Request: ${JSON.stringify(request)}`);
            commands[command](request)
                .then(data => {
                    // refactor the response handling for commands - Done!
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('Command completed:', { command });
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                    const responseData = data?.response?.data;
                    if (responseData) {
                        logger.warn('Command response data:', { responseData });
                    }
                })
                //.catch((err)=> {logger.error('Command error', {command, err})            
                //logger.info(commandStatusTopic);
                //client.publish(commandStatusTopic, CircularJSON.stringify({"Command": err}), {retain: true})});
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('Command Error!', { command, error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }

        else if (command === 'setChargeLevelTarget') {
            // Handle setChargeLevelTarget command with target charge level value
            let targetChargeLevel;

            if (!options) {
                logger.error('Options is undefined for setChargeLevelTarget command! A target charge level (0-100) is required.');
                return;
            }

            // Support both numeric value and object format
            if (typeof options === 'number') {
                targetChargeLevel = options;
            } else if (typeof options === 'object' && options.targetChargeLevel !== undefined) {
                targetChargeLevel = options.targetChargeLevel;
            } else if (typeof options === 'object' && options.tcl !== undefined) {
                targetChargeLevel = options.tcl;
            } else {
                logger.error('Invalid options for setChargeLevelTarget. Expected a number or object with targetChargeLevel/tcl property.');
                return;
            }

            logger.info('setChargeLevelTarget command sent:', { targetChargeLevel });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            
            // Call the command with targetChargeLevel as first parameter
            commands[command](targetChargeLevel, {})
                .then(data => {
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('setChargeLevelTarget command completed:', { targetChargeLevel });
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    logger.debug('setChargeLevelTarget response:', { data });
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                })
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('setChargeLevelTarget Command Error!', { command, error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }

        else if (command === 'getVehicleDetails') {
            // Handle getVehicleDetails command - doesn't take any parameters
            logger.warn('Command sent:', { command });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            
            commands.getVehicleDetails()
                .then(data => {
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('getVehicleDetails command completed');
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                    
                    // API returns data at data.data path (not response.data)
                    const responseData = data?.response?.data;
                    const directData = data?.data;
                    const actualData = responseData || directData;
                    
                    if (actualData) {
                        // Extract vehicle details
                        const vehicleDetails = actualData.vehicleDetails || actualData;
                        
                        const sensorTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/vehicle_details/config`;
                        const stateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/vehicle_details/state`;
                        
                        const sensorConfig = {
                            name: `${mqttHA.vehicle} Vehicle Details`,
                            unique_id: `${mqttHA.instance}_vehicle_details`,
                            state_topic: stateTopic,
                            json_attributes_topic: stateTopic,
                            value_template: '{{ value_json.state }}',
                            icon: 'mdi:car-info',
                            device: mqttHA.getDevicePayload(),
                            availability: {
                                topic: mqttHA.getAvailabilityTopic(),
                                payload_available: 'true',
                                payload_not_available: 'false'
                            }
                        };
                        
                        const sensorState = {
                            state: 'Available',
                            make: vehicleDetails.make,
                            model: vehicleDetails.model,
                            year: vehicleDetails.year,
                            vin: vehicleDetails.vin,
                            onstar_capable: vehicleDetails.onstarCapable,
                            image_url: vehicleDetails.imageUrl,
                            rpo_codes: vehicleDetails.rpoCodes,
                            order_date: vehicleDetails.orderDate,
                            color: vehicleDetails.color,
                            permissions: vehicleDetails.permissions,
                            vehicle_commands: vehicleDetails.vehicleCommands,
                            last_updated: completionTimestamp
                        };
                        
                        logResponseData('VEHICLE DETAILS', vehicleDetails);
                        
                        logger.info('Publishing vehicle details sensor configuration');
                        client.publish(sensorTopic, JSON.stringify(sensorConfig), { retain: true });
                        logger.info('Publishing vehicle details sensor state');
                        client.publish(stateTopic, JSON.stringify(sensorState), { retain: true });
                    }
                })
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('getVehicleDetails Command Error!', { error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }

        else if (command === 'getOnstarPlan') {
            // Handle getOnstarPlan command - doesn't take any parameters
            logger.warn('Command sent:', { command });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            
            commands.getOnstarPlan()
                .then(data => {
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('getOnstarPlan command completed');
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                    
                    // API returns data at data.data path (not response.data)
                    const responseData = data?.response?.data;
                    const directData = data?.data;
                    const actualData = responseData || directData;
                    
                    if (actualData) {
                        // Extract the data - structure has vehicleDetails with planInfo inside
                        const vehicleDetails = actualData.vehicleDetails || actualData;
                        
                        const sensorTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/onstar_plan/config`;
                        const stateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/onstar_plan/state`;
                        
                        // Count active plans - planInfo is inside vehicleDetails
                        const planInfo = vehicleDetails.planInfo || [];
                        const activePlans = planInfo.filter(p => p.status === 'Active').length;
                        
                        const sensorConfig = {
                            name: `${mqttHA.vehicle} OnStar Plan`,
                            unique_id: `${mqttHA.instance}_onstar_plan`,
                            state_topic: stateTopic,
                            json_attributes_topic: stateTopic,
                            value_template: '{{ value_json.state }}',
                            icon: 'mdi:shield-car',
                            device: mqttHA.getDevicePayload(),
                            availability: {
                                topic: mqttHA.getAvailabilityTopic(),
                                payload_available: 'true',
                                payload_not_available: 'false'
                            }
                        };
                        
                        const sensorState = {
                            state: `${activePlans} Active`,
                            make: vehicleDetails.make,
                            model: vehicleDetails.model,
                            year: vehicleDetails.year,
                            active_plans: activePlans,
                            total_plans: planInfo.length,
                            plan_info: planInfo,
                            plan_expiry_info: vehicleDetails.planExpiryInfo || [],
                            last_updated: completionTimestamp
                        };
                        
                        logResponseData('ONSTAR PLAN', vehicleDetails, { arrayKey: 'planInfo', itemLabel: 'Plan' });
                        
                        logger.info('Publishing OnStar plan sensor configuration');
                        client.publish(sensorTopic, JSON.stringify(sensorConfig), { retain: true });
                        logger.info('Publishing OnStar plan sensor state');
                        client.publish(stateTopic, JSON.stringify(sensorState), { retain: true });
                    }
                })
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('getOnstarPlan Command Error!', { error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }

        else if (command === 'getWarrantyInfo') {
            // Handle getWarrantyInfo command - doesn't take any parameters
            logger.warn('Command sent:', { command });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            
            commands.getWarrantyInfo()
                .then(data => {
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('getWarrantyInfo command completed');
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                    
                    const responseData = data?.response?.data;
                    const directData = data?.data;
                    const actualData = responseData || directData;
                    
                    if (actualData) {
                        const vehicleDetails = actualData.vehicleDetails || actualData;
                        
                        const sensorTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/warranty_info/config`;
                        const stateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/warranty_info/state`;
                        
                        const warrantyInfo = vehicleDetails.warrantyInfo || [];
                        // API returns uppercase statuses: APPLICABLE (current), EXPIRED, etc.
                        const activeWarranties = warrantyInfo.filter(w => {
                            const s = (w.status || '').toUpperCase();
                            return s === 'APPLICABLE' || s === 'ACTIVE';
                        }).length;
                        const expiredWarranties = warrantyInfo.filter(w => (w.status || '').toUpperCase() === 'EXPIRED').length;
                        
                        const sensorConfig = {
                            name: `${mqttHA.vehicle} Warranty Info`,
                            unique_id: `${mqttHA.instance}_warranty_info`,
                            state_topic: stateTopic,
                            json_attributes_topic: stateTopic,
                            value_template: '{{ value_json.state }}',
                            icon: 'mdi:shield-check',
                            device: mqttHA.getDevicePayload(),
                            availability: {
                                topic: mqttHA.getAvailabilityTopic(),
                                payload_available: 'true',
                                payload_not_available: 'false'
                            }
                        };
                        
                        const sensorState = {
                            state: `${activeWarranties} Applicable`,
                            active_warranties: activeWarranties,
                            expired_warranties: expiredWarranties,
                            total_warranties: warrantyInfo.length,
                            warranty_info: warrantyInfo,
                            last_updated: completionTimestamp
                        };
                        
                        logResponseData('WARRANTY INFO', vehicleDetails, { arrayKey: 'warrantyInfo', itemLabel: 'Warranty' });
                        
                        logger.info('Publishing warranty info sensor configuration');
                        client.publish(sensorTopic, JSON.stringify(sensorConfig), { retain: true });
                        logger.info('Publishing warranty info sensor state');
                        client.publish(stateTopic, JSON.stringify(sensorState), { retain: true });
                    }
                })
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('getWarrantyInfo Command Error!', { error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }

        else if (command === 'getSxmSubscriptionInfo') {
            // Handle getSxmSubscriptionInfo command - doesn't take any parameters
            logger.warn('Command sent:', { command });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            
            commands.getSxmSubscriptionInfo()
                .then(data => {
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('getSxmSubscriptionInfo command completed');
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                    
                    const responseData = data?.response?.data;
                    const directData = data?.data;
                    const actualData = responseData || directData;
                    
                    if (actualData) {
                        const vehicleDetails = actualData.vehicleDetails || actualData;
                        
                        const sensorTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/sxm_subscription/config`;
                        const stateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/sxm_subscription/state`;
                        
                        const sxmInfo = vehicleDetails.sxmSubscriptionInfo || {};
                        const subscriptions = sxmInfo.subscriptions || [];
                        // API uses marketType (e.g. "SUBSCRIBED") not status field
                        const activeSubscriptions = subscriptions.filter(s => {
                            const market = (s.marketType || '').toUpperCase();
                            const status = (s.status || '').toUpperCase();
                            return market === 'SUBSCRIBED' || status === 'ACTIVE' || status === 'SUBSCRIBED';
                        }).length;
                        
                        const sensorConfig = {
                            name: `${mqttHA.vehicle} SXM Subscription`,
                            unique_id: `${mqttHA.instance}_sxm_subscription`,
                            state_topic: stateTopic,
                            json_attributes_topic: stateTopic,
                            value_template: '{{ value_json.state }}',
                            icon: 'mdi:radio',
                            device: mqttHA.getDevicePayload(),
                            availability: {
                                topic: mqttHA.getAvailabilityTopic(),
                                payload_available: 'true',
                                payload_not_available: 'false'
                            }
                        };
                        
                        // channelAccountInfo is at the top level of sxmSubscriptionInfo, contains radioId, packageName, expiryDate
                        const channelInfo = sxmInfo.channelAccountInfo || null;
                        
                        const sensorState = {
                            state: activeSubscriptions > 0 ? `${activeSubscriptions} Subscribed` : 'None',
                            active_subscriptions: activeSubscriptions,
                            total_subscriptions: subscriptions.length,
                            subscriptions: subscriptions,
                            radio_id: channelInfo?.radioId || sxmInfo.radioId || null,
                            is_360_device: sxmInfo.is360Device || null,
                            channel_account_info: channelInfo,
                            package_name: channelInfo?.packageName || null,
                            expiry_date: channelInfo?.expiryDate || null,
                            last_updated: completionTimestamp
                        };
                        
                        logResponseData('SXM SUBSCRIPTION INFO', sxmInfo, { arrayKey: 'subscriptions', itemLabel: 'Subscription' });
                        
                        logger.info('Publishing SXM subscription sensor configuration');
                        client.publish(sensorTopic, JSON.stringify(sensorConfig), { retain: true });
                        logger.info('Publishing SXM subscription sensor state');
                        client.publish(stateTopic, JSON.stringify(sensorState), { retain: true });
                    }
                })
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('getSxmSubscriptionInfo Command Error!', { error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }

        else {
            logger.warn('Command sent:', { command }, { options });
            logger.warn(`Command Status Topic: ${commandStatusTopic}`);
            client.publish(commandStatusSensorConfig.topic, JSON.stringify(commandStatusSensorConfig.payload), { retain: true });
            client.publish(commandStatusSensorTimestampConfig.topic, JSON.stringify(commandStatusSensorTimestampConfig.payload), { retain: true });
            client.publish(commandStatusTopic,
                JSON.stringify({
                    "command": {
                        "error": {
                            "message": "Sent",
                            "response": {
                                "status": 0,
                                "statusText": "Sent"
                            }
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: true });
            commandFn(options || {})
                .then(async data => {
                    // refactor the response handling for commands - Done!
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    logger.warn('Command completed:', { command });
                    logger.warn(`Command Status Topic: ${commandStatusTopic}`);
                    client.publish(
                        commandStatusTopic,
                        JSON.stringify({
                            "command": {
                                "error": {
                                    "message": "Completed Successfully",
                                    "response": {
                                        "status": 0,
                                        "statusText": "Completed Successfully"
                                    }
                                }
                            },
                            "completionTimestamp": completionTimestamp
                        }), { retain: true }
                    );
                    const responseData = data?.response?.data;
                    if (responseData) {
                        logger.warn('Command response data:', { responseData });
                        
                        // Handle getVehicleRecallInfo command - create recall sensor
                        if (command === 'getVehicleRecallInfo') {
                            const recallConfig = mqttHA.getVehicleRecallConfig();
                            const recallState = mqttHA.getVehicleRecallStatePayload(data.response);
                            const recallStateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/vehicle_recalls/state`;
                            
                            logger.info('Publishing vehicle recall sensor configuration');
                            client.publish(recallConfig.topic, JSON.stringify(recallConfig.payload), { retain: true });
                            logger.info('Publishing vehicle recall sensor state');
                            client.publish(recallStateTopic, JSON.stringify(recallState), { retain: true });
                            
                            logger.info(`Recall sensor updated: ${recallState.recall_count} total recalls, ${recallState.active_recalls_count} active`);
                        }
                        
                        // Handle getEVChargingMetrics and refreshEVChargingMetrics commands - create EV charging sensors
                        if (command === 'getEVChargingMetrics' || command === 'refreshEVChargingMetrics') {
                            const evMetricsConfigs = mqttHA.getEVChargingMetricsConfigs(data.response);
                            
                            logger.info(`Publishing ${evMetricsConfigs.length} EV charging metric sensors...`);
                            
                            // Use Promise.all with publishAsync to ensure all publishes complete
                            // This ensures sensors update immediately when refreshEVChargingMetrics is called
                            const evPublishes = [];
                            for (const config of evMetricsConfigs) {
                                // Publish config
                                evPublishes.push(publishAsync(client, config.topic, JSON.stringify(config.payload), { retain: true }));
                                // Publish state - MQTT requires string, convert all types including booleans
                                const stateValue = String(config.state);
                                evPublishes.push(publishAsync(client, config.payload.state_topic, stateValue, { retain: true }));
                            }
                            await Promise.all(evPublishes);
                            
                            logger.info(`EV charging metrics updated: ${evMetricsConfigs.length} sensors published`);
                            
                            // Also update existing diagnostic sensors with fresh EV data
                            // This ensures sensors like CHARGE_STATE, EV_RANGE update immediately
                            // Only update sensors that already exist (were published by diagnostics)
                            const diagUpdates = mqttHA.getEVChargingMetricsDiagnosticUpdates(data.response);
                            if (diagUpdates.length > 0) {
                                const diagPublishes = [];
                                let updateCount = 0;
                                for (const update of diagUpdates) {
                                    // Get existing state: prefer stateCache if enabled, fallback to local tracker
                                    const existingState = isStateCacheEnabled() 
                                        ? getCachedState(update.topic)
                                        : diagnosticStateTracker.get(update.topic);
                                    
                                    // Only update if the diagnostic sensor exists (was published by diagnostics)
                                    // This prevents orphan data for vehicles without HIGH_VOLTAGE_BATTERY diagnostic
                                    if (!existingState) {
                                        logger.debug(`Skipping EV metric update for ${update.topic} - diagnostic sensor not configured`);
                                        continue;
                                    }
                                    
                                    // Merge new values into existing state
                                    const mergedState = { ...existingState, ...update.stateUpdates };
                                    
                                    // Update trackers for future merges
                                    if (isStateCacheEnabled()) {
                                        mergeState(update.topic, mergedState);
                                    }
                                    diagnosticStateTracker.set(update.topic, mergedState);
                                    
                                    diagPublishes.push(publishAsync(client, update.topic, JSON.stringify(mergedState), { retain: true }));
                                    updateCount++;
                                }
                                if (updateCount > 0) {
                                    await Promise.all(diagPublishes);
                                    logger.info(`Updated ${updateCount} diagnostic sensor(s) with fresh EV metrics`);
                                }
                            }
                        }
                        
                        // API v3 uses telemetry.data.position and telemetry.data.velocity
                        const position = responseData?.telemetry?.data?.position;
                        const velocity = responseData?.telemetry?.data?.velocity;
                        if (position && position.lat && position.lng) {
                            const topic = mqttHA.getStateTopic({ name: command });
                            const deviceTrackerConfigTopic = mqttHA.getDeviceTrackerConfigTopic();
                            const vehicle = mqttHA.vehicle.toString();

                            const locationData = {
                                latitude: parseFloat(position.lat),
                                longitude: parseFloat(position.lng),
                                speed: velocity && velocity.spdInKph ? parseFloat(velocity.spdInKph) : 0,
                                direction: velocity && velocity.dir ? parseFloat(velocity.dir) : 0
                            };

                            const deviceTrackerConfig = {
                                "json_attributes_topic": topic,
                                "name": vehicle,
                                "unique_id": MQTT.convertName(vehicle) + '_device_tracker_' + onstarConfig.vin,
                            };

                            logger.debug(vehicle)

                            client.publish(topic, JSON.stringify(locationData), { retain: true });

                            client.publish(deviceTrackerConfigTopic, JSON.stringify(deviceTrackerConfig), { retain: true });
                            logger.warn(`Published device_tracker config to topic: ${deviceTrackerConfigTopic}`);
                            logger.warn(`Published location to topic: ${topic}`);
                            logger.debug("Device Tracker Config:", deviceTrackerConfig);
                        }
                    }
                })
                //.catch((err)=> {logger.error('Command error', {command, err})            
                //logger.info(commandStatusTopic);
                //client.publish(commandStatusTopic, CircularJSON.stringify({"Command": err}), {retain: true})});
                .catch((e) => {
                    if (e instanceof Error) {
                        const completionTimestamp = new Date().toISOString();
                        logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                        const errorPayload = {
                            error: normalizeError(e)
                        };
                        logger.error('Command Error!', { command, error: errorPayload });
                        logger.error(`Command Status Topic for Errored Command: ${commandStatusTopic}`);
                        client.publish(commandStatusTopic,
                            JSON.stringify({
                                "command": errorPayload,
                                "completionTimestamp": completionTimestamp
                            }), { retain: true });
                    }
                });
        }
    });
    const topic = mqttHA.getCommandTopic();
    logger.info(`Subscribed to command topic: ${topic}`);
    
    // Use Promise wrapper for regular mqtt.subscribe() with timeout
    await new Promise((resolve, reject) => {
        const timeout = global.setTimeout(() => {
            reject(new Error('MQTT subscription timeout'));
        }, 10000); // 10 second timeout
        
        client.subscribe(topic, (error, granted) => {
            global.clearTimeout(timeout);
            if (error) {
                logger.error('MQTT subscription error:', error);
                reject(error);
            } else {
                logger.debug('MQTT subscription successful:', granted);
                resolve();
            }
        });
    });

};

logger.info('!-- Starting OnStar2MQTT Polling --!');
(async () => {
    try {
        const commands = init();
        const vehicle = await getCurrentVehicle(commands);

        const mqttHA = new MQTT(vehicle, mqttConfig.prefix, mqttConfig.namePrefix);
        const availTopic = mqttHA.getAvailabilityTopic();
        const client = await connectMQTT(availTopic);
        if (vehicle.needsRetainedInfo) {
            await restoreVehicleInfoFromMQTT(client, mqttHA);
        }
        await configureMQTT(commands, client, mqttHA);

        const configurations = new Map();
        const run = async () => {
            let topicArray;
            if (!mqttConfig.pollingStatusTopic) {
                topicArray = [mqttHA.getPollingStatusTopic(), '/', 'state'];
            } else {
                topicArray = [mqttConfig.pollingStatusTopic, '/', 'state'];
            }
            const pollingStatusTopicState = topicArray.map(item => item.topic || item).join('');
            logger.info(`pollingStatusTopicState: ${pollingStatusTopicState}`);

            const pollingStatusMessagePayload = mqttHA.createPollingStatusMessageSensorConfigPayload(pollingStatusTopicState, mqttConfig.listAllSensorsTogether);
            logger.debug("pollingStatusMessagePayload:", pollingStatusMessagePayload);
            const pollingStatusCodePayload = mqttHA.createPollingStatusCodeSensorConfigPayload(pollingStatusTopicState, mqttConfig.listAllSensorsTogether);
            logger.debug("pollingStatusCodePayload:", pollingStatusCodePayload);
            const pollingStatusMessageTimestampPayload = mqttHA.createPollingStatusTimestampSensorConfigPayload(pollingStatusTopicState, mqttConfig.listAllSensorsTogether);
            logger.debug("pollingStatusMessageTimestampPayload:", pollingStatusMessageTimestampPayload);

            client.publish(pollingStatusTopicState,
                JSON.stringify({
                    "error": {
                        "message": "Pending Initialization of OnStar2MQTT",
                        "response": {
                            "status": -2000,
                            "statusText": "Pending Initialization of OnStar2MQTT"
                        }
                    },
                    "completionTimestamp": new Date().toISOString()
                }), { retain: false })

            if (!buttonConfigsPublished) {
                client.publish(pollingStatusMessagePayload.topic, JSON.stringify(pollingStatusMessagePayload.payload), { retain: true });
                client.publish(pollingStatusCodePayload.topic, JSON.stringify(pollingStatusCodePayload.payload), { retain: true });
                client.publish(pollingStatusMessageTimestampPayload.topic, JSON.stringify(pollingStatusMessageTimestampPayload.payload), { retain: true });
                logger.info(`Polling Status Message Sensors Published!`);
            }

            let topicArrayTF;
            if (!mqttConfig.pollingStatusTopic) {
                topicArrayTF = [mqttHA.getPollingStatusTopic(), '/', 'lastpollsuccessful'];
            } else {
                topicArrayTF = [mqttConfig.pollingStatusTopic, '/', 'lastpollsuccessful'];
            }
            const pollingStatusTopicTF = topicArrayTF.map(item => item.topic || item).join('');
            logger.info(`pollingStatusTopicTF, ${pollingStatusTopicTF}`);

            if (!buttonConfigsPublished) {
                const pollingStatusTFPayload = mqttHA.createPollingStatusTFSensorConfigPayload(pollingStatusTopicTF, mqttConfig.listAllSensorsTogether);
                logger.debug("pollingStatusTFPayload:", pollingStatusTFPayload);
                client.publish(pollingStatusTFPayload.topic, JSON.stringify(pollingStatusTFPayload.payload), { retain: true });
                logger.info(`Polling Status TF Sensor Published!`);
            }

            client.publish(pollingStatusTopicTF, "false", { retain: true });

            const states = new Map();
            const v = vehicle;
            logger.info('Requesting diagnostics');
            logger.debug(`GetSupported: ${v.getSupported()}`);

            if (!buttonConfigsPublished) {
                const sensors = [
                    { name: 'oil_life', component: null, icon: 'mdi:oil-level' },
                    // Tire pressure message sensors removed - OnStar API does not provide tire pressure messages
                    // Only provides STATUS values (TPM_STATUS_NOMINAL, etc.) which are already captured in tire pressure status sensors
                ];

                for (let sensor of sensors) {
                    const sensorMessagePayload = mqttHA.createSensorMessageConfigPayload(sensor.name, sensor.component, sensor.icon);
                    logger.debug(`Sensor Message Payload: ${sensor.name}, ${sensor.component}`, sensorMessagePayload);
                    client.publish(sensorMessagePayload.topic, JSON.stringify(sensorMessagePayload.payload), { retain: true });
                }
                logger.info(`Sensor Message Configs Published!`);
            }

            function publishButtonConfigs() {
                // Only run on initial startup
                if (!buttonConfigsPublished) {
                    // Get supported commands            
                    logger.debug(`Supported Commands: ${v.getSupportedCommands()}`);

                    // Get button configs and payloads
                    let tasks;
                    if (mqttConfig.listAllSensorsTogether === true) {
                        tasks = [
                            mqttHA.createButtonConfigPayload(v),
                        ];
                    } else {
                        tasks = [
                            mqttHA.createButtonConfigPayload(v),
                            mqttHA.createButtonConfigPayloadCSMG(v),
                        ];
                    }

                    tasks.forEach(({ buttonConfigs, configPayloads }, taskIndex) => {
                        // Publish button config and payload for each button in first set
                        buttonConfigs.forEach((buttonConfig, index) => {
                            const configPayload = configPayloads[index];
                            const buttonType = taskIndex === 0 ? "Button" : "Button for Command Status";
                            logger.warn(`${buttonType} Config Topic: ${JSON.stringify(buttonConfig)}`);
                            logger.debug(`${buttonType} Config Payload: ${JSON.stringify(configPayload)}`);

                            // Publish configPayload as the payload to the respective MQTT topic
                            logger.debug(`Publishing ${buttonType} Config: ${buttonConfig} Payload: ${JSON.stringify(configPayload)}`);
                            client.publish(buttonConfig, JSON.stringify(configPayload), { retain: true });
                        });
                    });
                    buttonConfigsPublished = 'true';
                    logger.info(`Button Configs Published!`);
                }
            }
            publishButtonConfigs();

                        // Publish vehicle image entity
            async function downloadAndCacheImage(imageUrl) {
                try {
                    logger.info('Downloading vehicle image for caching...');
                    const response = await axios.get(imageUrl, {
                        responseType: 'arraybuffer',
                        timeout: 30000, // 30 second timeout
                        headers: {
                            'User-Agent': 'OnStar2MQTT/2.1.1'
                        }
                    });
                    
                    // Convert to base64 (raw format for HA image_topic)
                    const base64Image = Buffer.from(response.data, 'binary').toString('base64');
                    
                    // Cache as raw base64 for HA image entity
                    cachedVehicleImageBase64 = base64Image;
                    logger.info(`Vehicle image downloaded and cached (${Math.round(base64Image.length / 1024)}KB)`);
                    
                    return cachedVehicleImageBase64;
                } catch (e) {
                    logger.error('Failed to download vehicle image:', e.message);
                    return null;
                }
            }

            async function publishVehicleImage() {
                const imageConfig = mqttHA.getVehicleImageConfig();
                const imageStateTopic = `${mqttHA.prefix}/image/${mqttHA.instance}/vehicle_image/state`;
                
                try {
                    logger.info('Publishing vehicle image entity...');
                    const vehiclesRes = await commands.getAccountVehicles();
                    const vehiclesData = vehiclesRes?.data?.vehicles || vehiclesRes?.response?.data?.vehicles;
                    const currentVehicleData = vehiclesData?.find(vehicle => 
                        vehicle.vin.toLowerCase() === onstarConfig.vin.toLowerCase()
                    );
                    
                    if (currentVehicleData && currentVehicleData.imageUrl) {
                        const imageUrl = mqttHA.getVehicleImageStatePayload(currentVehicleData);
                        
                        // Download and cache the image (or use cached version)
                        let imageData = cachedVehicleImageBase64;
                        if (!imageData) {
                            imageData = await downloadAndCacheImage(imageUrl);
                        }
                        
                        // Always publish config to ensure entity exists
                        await publishAsync(client, imageConfig.topic, JSON.stringify(imageConfig.payload), { retain: true });
                        
                        if (imageData) {
                            // Publish base64 image data for HA to cache locally
                            await publishAsync(client, imageStateTopic, imageData, { retain: true });
                            logger.info('Vehicle image published with cached base64 data');
                        } else {
                            // Fallback to URL if download failed
                            await publishAsync(client, imageStateTopic, imageUrl, { retain: true });
                            logger.warn('Vehicle image published with URL (download failed, using fallback)');
                        }
                    } else {
                        // Publish config anyway so entity exists but mark as unavailable
                        logger.warn('No vehicle image URL found - entity will be created but marked unavailable');
                        await publishAsync(client, imageConfig.topic, JSON.stringify(imageConfig.payload), { retain: true });
                        await publishAsync(client, imageStateTopic, '', { retain: true });
                    }
                } catch (e) {
                    // Leave the retained image state alone so a transient API failure doesn't erase it.
                    logger.warn(`Unable to refresh vehicle image, keeping the last published image: ${e.message}`);
                    try {
                        await publishAsync(client, imageConfig.topic, JSON.stringify(imageConfig.payload), { retain: true });
                    } catch (publishError) {
                        logger.error('Failed to publish vehicle image entity config:', publishError);
                    }
                }
            }
            await publishVehicleImage();

            // Publish vehicle recall sensor
            async function publishVehicleRecalls() {
                try {
                    logger.info('Publishing vehicle recall sensor...');
                    const recallRes = await commands.getVehicleRecallInfo();
                    
                    logger.debug('Recall response:', JSON.stringify(recallRes));
                    
                    // Try different response paths
                    const responseData = recallRes?.response || recallRes;
                    const hasData = responseData?.data?.vehicleDetails?.recallInfo || 
                                   responseData?.data?.dataPresent;
                    
                    if (responseData && hasData !== undefined) {
                        const recallConfig = mqttHA.getVehicleRecallConfig();
                        const recallState = mqttHA.getVehicleRecallStatePayload(responseData);
                        const recallStateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/vehicle_recalls/state`;
                        
                        // Publish config and state
                        await publishAsync(client, recallConfig.topic, JSON.stringify(recallConfig.payload), { retain: true });
                        await publishAsync(client, recallStateTopic, JSON.stringify(recallState), { retain: true });
                        
                        logger.info(`Vehicle recall sensor published: ${recallState.recall_count} total recalls, ${recallState.active_recalls_count} active`);
                    } else {
                        logger.warn('No recall data received from getVehicleRecallInfo');
                        const recallConfig = mqttHA.getVehicleRecallConfig();
                        const emptyState = mqttHA.getVehicleRecallStatePayload({ data: { vehicleDetails: { recallInfo: [] } } });
                        const recallStateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/vehicle_recalls/state`;
                        
                        await publishAsync(client, recallConfig.topic, JSON.stringify(recallConfig.payload), { retain: true });
                        await publishAsync(client, recallStateTopic, JSON.stringify(emptyState), { retain: true });
                        logger.info('Vehicle recall sensor created with empty state (no recalls found)');
                    }
                } catch (e) {
                    // Leave the retained recall state alone so an API failure doesn't report open recalls as cleared.
                    logger.warn(`Unable to refresh vehicle recalls, keeping the last published state: ${e.message}`);
                    try {
                        const recallConfig = mqttHA.getVehicleRecallConfig();
                        await publishAsync(client, recallConfig.topic, JSON.stringify(recallConfig.payload), { retain: true });
                    } catch (publishError) {
                        logger.error('Failed to publish vehicle recall sensor config:', publishError);
                    }
                }
            }
            await publishVehicleRecalls();

            const statsRes = await commands.diagnostics({ diagnosticItem: v.getSupported() });
            logger.info('Diagnostic request status', { status: statsRes?.status });
            
            // API CHANGE: New API v3 format changes diagnostic response structure
            // Old path: response.data.commandResponse.body.diagnosticResponse (array)
            // New path: response.data.diagnostics (array within HealthStatusResponse object)
            let diagnosticResponses = statsRes?.response?.data?.commandResponse?.body?.diagnosticResponse;
            
            // If old path doesn't exist, try new API v3 path  
            if (!diagnosticResponses) {
                diagnosticResponses = statsRes?.response?.data?.diagnostics;
            }
            
            const stats = diagnosticResponses?.map(
                d => new Diagnostic(d)
            );
            logger.debug('Diagnostic request response:', { stats: stats?.map(s => s.toString()) || [] });

            // API CHANGE: Process advanced diagnostics from API v3
            let advancedDiagnostic = null;
            const advDiagnosticsResponse = statsRes?.response?.data?.advDiagnostics;
            if (advDiagnosticsResponse && advDiagnosticsResponse.diagnosticSystems) {
                advancedDiagnostic = new AdvancedDiagnostic(advDiagnosticsResponse);
                logger.debug('Advanced diagnostic response:', { advDiag: advancedDiagnostic.toString() });
            }

            for (const s of stats) {
                if (!s.hasElements()) {
                    continue;
                }
                // configure once, then set or update states
                for (const d of s.diagnosticElements) {
                    const topic = mqttHA.getConfigTopic(d)
                    const payload = mqttHA.getConfigPayload(s, d);
                    configurations.set(topic, { configured: false, payload });
                }
                
                // API CHANGE: Add configs for group-level status fields (API v3)
                const statusConfigs = mqttHA.getStatusFieldConfigs(s);
                for (const { topic, payload } of statusConfigs) {
                    configurations.set(topic, { configured: false, payload });
                }

                const topic = mqttHA.getStateTopic(s);
                const payload = mqttHA.getStatePayload(s);
                // Merge with cached state to preserve fields from previous updates
                const mergedPayload = mergeState(topic, payload);
                states.set(topic, mergedPayload);
                // Also track in local Map for EV metrics updates (works regardless of cache setting)
                diagnosticStateTracker.set(topic, mergedPayload);
            }
            
            // API CHANGE: Configure and publish advanced diagnostics sensors (API v3)
            if (advancedDiagnostic && advancedDiagnostic.hasSystems()) {
                for (const system of advancedDiagnostic.diagnosticSystems) {
                    const { topic, payload } = mqttHA.getAdvancedDiagnosticConfig(system, advancedDiagnostic.cts);
                    configurations.set(topic, { configured: false, payload });
                }
                
                const advStateTopic = `homeassistant/${v.vin}/adv_diag/state`;
                const advStatePayload = mqttHA.getAdvancedDiagnosticStatePayload(advancedDiagnostic);
                // Merge with cached state to preserve fields from previous updates
                const mergedAdvPayload = mergeState(advStateTopic, advStatePayload);
                states.set(advStateTopic, mergedAdvPayload);
            }
            
            const publishes = [];
            // publish sensor configs
            for (let [topic, config] of configurations) {
                // configure once
                if (!config.configured) {
                    config.configured = true;
                    const { payload } = config;
                    logger.info('Publishing message:', { topic, payload });
                    publishes.push(
                        publishAsync(client, topic, JSON.stringify(payload), { retain: true })
                    );
                }
            }
            // update sensor states
            for (let [topic, state] of states) {
                logger.info('Publishing message:', { topic, state });
                publishes.push(
                    publishAsync(client, topic, JSON.stringify(state), { retain: true })
                );
            }

            await Promise.all(publishes);

            const completionTimestamp = new Date().toISOString();
            logger.debug(`Completion Timestamp: ${completionTimestamp}`);
            //client.publish(pollingStatusTopicState, JSON.stringify({"ok":{"message":"Data Polled Successfully"}}), {retain: false});
            client.publish(pollingStatusTopicState,
                JSON.stringify({
                    "error": {
                        "message": "N/A",
                        "response": {
                            "status": 0,
                            "statusText": "N/A"
                        }
                    },
                    "completionTimestamp": completionTimestamp
                }), { retain: true })
            client.publish(pollingStatusTopicTF, "true", { retain: true });
        };

        let isRunning = false;
        const main = async () => {
            if (isRunning) {
                logger.warn('Previous polling operation still running, skipping this interval');
                return;
            }
            
            isRunning = true;
            try {
                logger.debug('Starting main function run()');
                await run();
                logger.debug('Main function run() completed successfully');
                logger.info('Updates complete, sleeping.');
            } catch (e) {
                logger.error('Error in main function run():', e);
                
                let topicArray;
                if (!mqttConfig.pollingStatusTopic) {
                    topicArray = [mqttHA.getPollingStatusTopic(), '/', 'state'];
                } else {
                    topicArray = [mqttConfig.pollingStatusTopic, '/', 'state'];
                }
                const pollingStatusTopicState = topicArray.map(item => item.topic || item).join('');
                logger.debug('pollingStatusTopicState', { pollingStatusTopicState });

                let topicArrayTF;
                if (!mqttConfig.pollingStatusTopic) {
                    topicArrayTF = [mqttHA.getPollingStatusTopic(), '/', 'lastpollsuccessful'];
                } else {
                    topicArrayTF = [mqttConfig.pollingStatusTopic, '/', 'lastpollsuccessful'];
                }
                const pollingStatusTopicTF = topicArrayTF.map(item => item.topic || item).join('');
                logger.debug('pollingStatusTopicTF', { pollingStatusTopicTF });

                if (e instanceof Error) {
                    const errorPayload = {
                        error: normalizeError(e)
                    };
                    const completionTimestamp = new Date().toISOString();
                    logger.debug(`Completion Timestamp: ${completionTimestamp}`);
                    client.publish(pollingStatusTopicState,
                        JSON.stringify({
                            ...errorPayload,
                            "completionTimestamp": completionTimestamp
                        }), { retain: true })
                    logger.error('Error Polling Data:', { error: errorPayload });
                    client.publish(pollingStatusTopicTF, "false", { retain: true })

                } else {
                    const completionTimestamp = new Date().toISOString();
                    // For non-Error objects, wrap in a basic structure
                    const errorPayload = {
                        error: {
                            message: String(e),
                            response: { status: 0, statusText: 'Unknown Error' }
                        }
                    };
                    client.publish(pollingStatusTopicState,
                        JSON.stringify({
                            ...errorPayload,
                            "completionTimestamp": completionTimestamp
                        }), { retain: true })
                    logger.error('Error Polling Data:', { error: errorPayload });
                    client.publish(pollingStatusTopicTF, "false", { retain: true })
                }
            } finally {
                isRunning = false;
            }
        };

        // Run initial poll after a short delay to avoid overlapping with setup
        global.setTimeout(() => {
            main();
        }, 5000);

        let refreshInterval;
        const refreshIntervalTopic = mqttHA.getRefreshIntervalTopic();
        const refreshIntervalCurrentValTopic = mqttHA.getRefreshIntervalCurrentValTopic();
        logger.info(`refreshIntervalTopic: ${refreshIntervalTopic}`);
        logger.info(`refreshIntervalCurrentValTopic: ${refreshIntervalCurrentValTopic}`);

        if (!refreshIntervalConfigPublished) {
            const pollingRefreshIntervalPayload = mqttHA.createPollingRefreshIntervalSensorConfigPayload(refreshIntervalCurrentValTopic, mqttConfig.listAllSensorsTogether);
            logger.debug("pollingRefreshIntervalSensorConfigPayload:", pollingRefreshIntervalPayload);
            client.publish(pollingRefreshIntervalPayload.topic, JSON.stringify(pollingRefreshIntervalPayload.payload), { retain: true });
            refreshIntervalConfigPublished = 'true';
            logger.info(`Polling Refresh Interval Sensor Published!`);
        }

        // Subscribe to the topic
        client.subscribe(refreshIntervalTopic);
        // Set initial interval
        refreshInterval = setInterval(main, onstarConfig.refreshInterval);
        logger.info(`Initial refreshInterval: ${onstarConfig.refreshInterval}`);
        client.publish(refreshIntervalCurrentValTopic, onstarConfig.refreshInterval.toString(), { retain: true });
        //client.publish(refreshIntervalTopic, onstarConfig.refreshInterval.toString(), { retain: true });

        // Set up recall checking on a separate interval
        const checkRecalls = async () => {
            try {
                logger.info('Checking vehicle recalls...');
                const recallData = await commands.getVehicleRecallInfo();
                
                if (recallData && recallData.response) {
                    const recallConfig = mqttHA.getVehicleRecallConfig();
                    const recallState = mqttHA.getVehicleRecallStatePayload(recallData.response);
                    const recallStateTopic = `${mqttHA.prefix}/sensor/${mqttHA.instance}/vehicle_recalls/state`;
                    
                    await publishAsync(client, recallConfig.topic, JSON.stringify(recallConfig.payload), { retain: true });
                    await publishAsync(client, recallStateTopic, JSON.stringify(recallState), { retain: true });
                    
                    logger.info(`Recall sensor updated: ${recallState.recall_count} total recalls, ${recallState.active_recalls_count} active`);
                    
                    if (recallState.active_recalls_count > 0) {
                        logger.warn(`⚠️  Vehicle has ${recallState.active_recalls_count} active recall(s)!`);
                    }
                } else {
                    logger.warn('No recall data received from getVehicleRecallInfo');
                }
            } catch (e) {
                logger.error('Error checking recalls:', e);
            }
        };
        
        // Initial recall check on startup
        await checkRecalls();
        
        // Set up periodic recall checking
        setInterval(checkRecalls, onstarConfig.recallRefreshInterval);
        logger.info(`Recall check interval set to ${onstarConfig.recallRefreshInterval}ms (${onstarConfig.recallRefreshInterval / (60 * 60 * 1000)} hours)`);

        client.on('message', async (topic, message) => {
            if (topic === refreshIntervalTopic) {
                const newRefreshInterval = parseInt(message.toString());
                // Clear previous interval
                clearInterval(refreshInterval);
                // Start new interval with updated refresh interval
                refreshInterval = setInterval(main, newRefreshInterval);
                logger.info(`Updated refreshInterval to ${newRefreshInterval}`);
                client.publish(refreshIntervalCurrentValTopic, newRefreshInterval.toString(), { retain: true });
            }
        });

    } catch (e) {
        logger.error('Main function error:', { error: e, message: e.message, stack: e.stack });
    }
})();
