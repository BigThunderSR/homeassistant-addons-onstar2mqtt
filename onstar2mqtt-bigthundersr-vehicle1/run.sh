#!/usr/bin/with-contenv bashio
set +u

export VEHICLE_NAME=$(bashio::config 'VEHICLE_NAME')
export ONSTAR_DEVICEID=$(bashio::config 'ONSTAR_DEVICEID')
export ONSTAR_VIN=$(bashio::config 'ONSTAR_VIN')
export ONSTAR_USERNAME=$(bashio::config 'ONSTAR_USERNAME')
export ONSTAR_PASSWORD=$(bashio::config 'ONSTAR_PASSWORD')
export ONSTAR_TOTP=$(bashio::config 'ONSTAR_TOTP')
export ONSTAR_PIN=$(bashio::config 'ONSTAR_PIN')
export TOKEN_LOCATION=$(bashio::config 'TOKEN_LOCATION')
# Leave unset when empty: the app treats a set variable as an override
for name in ONSTAR_VEHICLE_MAKE ONSTAR_VEHICLE_MODEL ONSTAR_VEHICLE_YEAR; do
  if bashio::config.has_value "$name"; then
    export "$name=$(bashio::config "$name")"
  fi
done
export ONSTAR_URL=$(bashio::config 'ONSTAR_URL')
export ONSTAR_REFRESH=$(bashio::config 'ONSTAR_REFRESH')
export ONSTAR_RECALL_REFRESH=$(bashio::config 'ONSTAR_RECALL_REFRESH')
export ONSTAR_PULL_REFRESH_INTERVAL=$(bashio::config 'ONSTAR_PULL_REFRESH_INTERVAL')
export ONSTAR_PULL_REFRESH_SETTLE=$(bashio::config 'ONSTAR_PULL_REFRESH_SETTLE')
export ONSTAR_POLL_INTERVAL=$(bashio::config 'ONSTAR_POLL_INTERVAL')
export ONSTAR_POLL_TIMEOUT=$(bashio::config 'ONSTAR_POLL_TIMEOUT')
export ONSTAR_STATE_CACHE=$(bashio::config 'ONSTAR_STATE_CACHE')
export OPENID_CLOCK_TOLERANCE_SEC=$(bashio::config 'OPENID_CLOCK_TOLERANCE_SEC')
export MQTT_HOST=$(bashio::config 'MQTT_HOST')
export MQTT_USERNAME=$(bashio::config 'MQTT_USERNAME')
export MQTT_PASSWORD=$(bashio::config 'MQTT_PASSWORD')
export MQTT_PORT=$(bashio::config 'MQTT_PORT')
export MQTT_PREFIX=$(bashio::config 'MQTT_PREFIX')
export MQTT_ONSTAR_POLLING_STATUS_TOPIC=$(bashio::config 'MQTT_ONSTAR_POLLING_STATUS_TOPIC')
export MQTT_LIST_ALL_SENSORS_TOGETHER=$(bashio::config 'MQTT_LIST_ALL_SENSORS_TOGETHER')
export MQTT_TLS=$(bashio::config 'MQTT_TLS')
export MQTT_REJECT_UNAUTHORIZED=$(bashio::config 'MQTT_REJECT_UNAUTHORIZED')
export MQTT_CA_FILE=$(bashio::config 'MQTT_CA_FILE')
export MQTT_CERT_FILE=$(bashio::config 'MQTT_CERT_FILE')
export MQTT_KEY_FILE=$(bashio::config 'MQTT_KEY_FILE')
export LOG_LEVEL=$(bashio::config 'LOG_LEVEL')
export LOG_REDACT=$(bashio::config 'LOG_REDACT')
export ONSTAR_DUMP_BUTTON_REDACT=$(bashio::config 'ONSTAR_DUMP_BUTTON_REDACT')
export ONSTAR_DIAGNOSTIC_DUMP=$(bashio::config 'ONSTAR_DIAGNOSTIC_DUMP')
export ONSTAR_DIAGNOSTIC_DUMP_DIR=$(bashio::config 'ONSTAR_DIAGNOSTIC_DUMP_DIR')

bashio::log.info "Starting OnStar2MQTT for $VEHICLE_NAME..."
npm run start
