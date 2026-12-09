// Registering an agent is one import. This file is the list, and it is the only
// file that changes when an agent is added.
//
// It exists because TypeScript cannot enumerate a directory: `agents/*.ts`
// exporting a default agent is a convention this file has to honour by hand,
// and a test asserts that every file defining an agent appears here.

import { registerAgent } from './registry'

export const registerAll = () => {
  // `inspector` lands in its own change; nothing registers yet.
}

registerAll()
