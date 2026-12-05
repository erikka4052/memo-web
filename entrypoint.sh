#!/bin/sh
set -e
if [ -z "$UUID" ]; then
  echo "UUID env var is required" >&2
  exit 1
fi
mkdir -p /tmp/gateway /tmp/nginx-tmp/client_body /tmp/nginx-tmp/proxy /tmp/nginx-tmp/fastcgi /tmp/nginx-tmp/uwsgi /tmp/nginx-tmp/scgi
cat > /tmp/gateway/config.json <<EOF
{
  "log": { "loglevel": "warning" },
  "inbounds": [
    {
      "port": 10086,
      "listen": "127.0.0.1",
      "protocol": "vless",
      "settings": { "clients": [{ "id": "$UUID" }], "decryption": "none" },
      "streamSettings": { "network": "ws", "wsSettings": { "path": "/ce65f4d7e7fd22951a6f9cb1" } }
    }
  ],
  "outbounds": [{ "protocol": "freedom", "settings": {} }]
}
EOF
/usr/sbin/nginx -t -c /etc/nginx/nginx.conf
/usr/sbin/nginx -c /etc/nginx/nginx.conf
exec /usr/bin/gateway -config /tmp/gateway/config.json
