#!/usr/bin/env bash
# Future VM only. Install packages on a clean Noble host before adding any secrets.
set -euo pipefail
source /etc/os-release
[[ $EUID == 0 && $ID == ubuntu && $VERSION_ID == 24.04 && $(dpkg --print-architecture) == arm64 ]]
apt-get update
apt-get install -y --no-install-recommends build-essential cmake git curl ca-certificates gnupg ffmpeg util-linux python3.12-venv unzip bzip2 xz-utils jq openssl age time
install -d -m 755 /etc/apt/keyrings
curl -fsSL https://pgp.mongodb.com/server-8.0.asc | gpg --dearmor --yes -o /etc/apt/keyrings/callbot-mongo.gpg
curl -fsSL https://packages.redis.io/gpg | gpg --dearmor --yes -o /etc/apt/keyrings/callbot-redis.gpg
chmod 644 /etc/apt/keyrings/callbot-{mongo,redis}.gpg
echo 'deb [arch=arm64 signed-by=/etc/apt/keyrings/callbot-mongo.gpg] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse' >/etc/apt/sources.list.d/callbot-mongo.list
echo 'deb [arch=arm64 signed-by=/etc/apt/keyrings/callbot-redis.gpg] https://packages.redis.io/deb noble main' >/etc/apt/sources.list.d/callbot-redis.list
apt-get update
mongo=8.0.40
redis='6:7.2.17-1rl1~noble1'
apt-get install -y "mongodb-org=$mongo" "mongodb-org-database=$mongo" "mongodb-org-server=$mongo" "mongodb-org-mongos=$mongo" "mongodb-org-shell=$mongo" "mongodb-org-tools=$mongo" "mongodb-org-database-tools-extra=$mongo" "redis-server=$redis" "redis-tools=$redis"
