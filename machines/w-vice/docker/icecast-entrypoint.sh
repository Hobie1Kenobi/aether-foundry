#!/bin/sh
# Render Icecast passwords from environment into a runtime config, then start Icecast2.
# Passwords come from a local gitignored .env; never commit real values.
set -e
SRC="${ICECAST_SOURCE_PASSWORD:-change-me-local}"
ADM="${ICECAST_ADMIN_PASSWORD:-change-me-local}"
sed -e "s|<source-password>REPLACE_VIA_LOCAL_ENV</source-password>|<source-password>${SRC}</source-password>|" \
    -e "s|<relay-password>REPLACE_VIA_LOCAL_ENV</relay-password>|<relay-password>${SRC}</relay-password>|" \
    -e "s|<admin-password>REPLACE_VIA_LOCAL_ENV</admin-password>|<admin-password>${ADM}</admin-password>|" \
    /etc/icecast2/icecast.xml.tmpl > /tmp/icecast.xml
exec icecast2 -c /tmp/icecast.xml
