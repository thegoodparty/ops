import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { pinQuery } from './databricks'
import { legFor } from './grafana'

// The two transforms that decide what a case actually reads. Both are pure, and
// both are wrong in ways that would look like an agent failure rather than a
// framework bug, which is why they are tested directly.

describe('pinning a query to an instant', () => {
  const instant = '2026-11-14T18:00:00Z'

  it('pins a single table', () => {
    assert.equal(
      pinQuery('select * from dbt.m_civics', instant),
      "select * from dbt.m_civics TIMESTAMP AS OF '2026-11-14T18:00:00Z'",
    )
  })

  it('pins both sides of a join', () => {
    assert.equal(
      pinQuery(
        'select * from dbt.m_civics c join dbt.m_people p on p.id = c.person_id',
        instant,
      ).match(/TIMESTAMP AS OF/g)?.length,
      2,
    )
  })

  it('leaves a query that pins itself alone', () => {
    const query = "select * from dbt.m_civics TIMESTAMP AS OF '2026-01-01'"
    assert.equal(pinQuery(query, instant), query)
  })

  it('does not pin a CTE name', () => {
    // Pinning a CTE is a syntax error in the warehouse, and a case that fails
    // for that reason is a puzzle rather than a signal.
    const pinned = pinQuery(
      'with recent as (select * from dbt.m_civics) select * from recent',
      instant,
    )
    assert.match(pinned, /dbt\.m_civics TIMESTAMP AS OF/)
    assert.doesNotMatch(pinned, /recent TIMESTAMP AS OF/)
  })
})

describe('choosing a logs leg', () => {
  const now = new Date('2026-12-09T00:00:00Z')

  it('reads Loki for a recent instant', () => {
    assert.equal(legFor('2026-12-01T00:00:00Z', now), 'loki')
  })

  it('reads the archive for an instant past retention', () => {
    assert.equal(legFor('2026-09-01T00:00:00Z', now), 'archive')
  })

  it('has no silent fallback: the boundary is a decision, not a retry', () => {
    // A fallback either way would hide a case reading a truncated window, so the
    // instant picks the leg and a failure stays a failure.
    assert.equal(legFor('2026-11-20T00:00:00Z', now), 'loki')
    assert.equal(legFor('2026-11-01T00:00:00Z', now), 'archive')
  })
})
