#!/bin/bash

# The Dockerfile sets the server working directory.
exec nice -n -20 node server.js "$@"
