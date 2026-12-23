#!/bin/sh

set -eu

if [ "$#" -ne 1 ]; then
	echo "Usage: retry-docker-pull.sh <image>" >&2
	exit 2
fi

IMAGE=$1
DOCKER_COMMAND=${DOCKER_COMMAND:-docker}
SLEEP_COMMAND=${SLEEP_COMMAND:-sleep}

attempt=1
while ! "$DOCKER_COMMAND" pull --platform linux/amd64 "$IMAGE"; do
	if [ "$attempt" -ge 4 ]; then
		echo "Unable to pull pinned NSIS build image after $attempt attempts." >&2
		exit 1
	fi
	delay=$((5 * attempt * attempt))
	echo "Pull attempt $attempt failed; retrying in ${delay}s..." >&2
	"$SLEEP_COMMAND" "$delay"
	attempt=$((attempt + 1))
done
