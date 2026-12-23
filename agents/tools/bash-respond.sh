#!/bin/sh
# The AgentCore Runtime contract: GET /ping must answer 200 and POST /invocations
# must exist. Nothing reaches either — a run's commands come from
# InvokeAgentRuntimeCommand — so one 200 for every request is the whole server.
printf 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{"status":"Healthy"}'
