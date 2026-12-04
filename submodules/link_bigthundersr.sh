#!/bin/sh
# Hard-links the shared onstar2mqtt sources from the submodule into each add-on.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
upstream="$root/submodules/bigthundersr/onstar2mqtt"

for n in 1 2 3 4; do
    echo "Vehicle $n"
    addon="$root/onstar2mqtt-bigthundersr-vehicle$n"

    ln -f "$upstream/package.json" "$addon/package.json"
    ln -f "$upstream/package-lock.json" "$addon/package-lock.json"
    ln -f "$upstream/HA-MQTT.md" "$addon/DOCS.md"

    # Link every file so new upstream modules are picked up without editing this script
    for dir in src scripts; do
        (cd "$upstream" && find "$dir" -type f) | while read -r file; do
            mkdir -p "$addon/$(dirname "$file")"
            ln -f "$upstream/$file" "$addon/$file"
        done
    done
done

echo "Done!"
