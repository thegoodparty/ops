import assert from 'node:assert/strict'
import { defineAgentEvalSuite } from '../eval'
import example, { exampleTools } from './agent'

// The suite binds the same tools the live agent gets, over the checkout `prepare`
// makes at the case's instant, so a case reads the repository as it was then and
// the agent cannot tell a case from a live run.
//
// Every fact a case asks for is in the checked-out repo, so the model has to call
// a repo tool to answer. Each check looks for one token the repo contains: loose
// on wording, strict on the fact.
export default defineAgentEvalSuite(
  example,
  {
    tools: exampleTools,
  },
  [
    {
      id: 'names the node version the repo pins',
      request: {
        prompt:
          'What Node.js version does this repository pin in .nvmrc? Answer with the version number.',
      },
      world: { instant: '2026-12-14T18:00:00Z' },
      check: ({ output }) => {
        assert.match(output.response, /22\.23\.4/)
      },
    },
    {
      id: 'reads what the agent:eval script runs',
      request: {
        prompt:
          'What command does the "agent:eval" script in package.json run? Name the test file glob it passes to tsx.',
      },
      world: { instant: '2026-12-14T18:00:00Z' },
      check: ({ output }) => {
        assert.match(output.response, /agents\/\*\*\/evals\.ts/)
      },
    },
    {
      id: 'names the workflow triggered by issue_comment',
      request: {
        prompt:
          'Which workflow file under .github/workflows is triggered by an issue_comment event? Answer with its filename.',
      },
      world: { instant: '2026-12-14T18:00:00Z' },
      check: ({ output }) => {
        assert.match(output.response, /delegate-eval\.yml/)
      },
    },
  ],
)
