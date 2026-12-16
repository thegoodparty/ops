#!/usr/bin/env tsx
// Prints the content digest the agent image is tagged with.
//
// The stack (`deploy-infrastructure/agents/index.ts`) resolves the tag it expects
// through `agentImageDigest`, and the deploy workflow tags the image it pushes.
// Having the workflow call this, which calls the same function, means there is one
// implementation of the digest and nothing for the two to drift apart from.
import { agentImageDigest } from "../deploy-infrastructure/agents/index";

process.stdout.write(agentImageDigest());
