#!/usr/bin/env tsx
// Prints the repository name and content digest the agent image is tagged with,
// as `<repository>` and `<digest>` on two lines.
//
// The stack (`deploy-infrastructure/agents/index.ts`) resolves the tag it expects
// through `agentImageDigest` and the repository through `AGENT_IMAGE_REPOSITORY_NAME`.
// The deploy workflow reads both from here so there is one implementation of each
// and nothing for the two to drift apart from.
import {
  AGENT_IMAGE_REPOSITORY_NAME,
  agentImageDigest,
} from "../deploy-infrastructure/agents/index";

process.stdout.write(`${AGENT_IMAGE_REPOSITORY_NAME}\n${agentImageDigest()}\n`);
