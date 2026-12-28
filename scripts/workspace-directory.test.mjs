import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceDirectory } from '../lib/workspace-directory.js'

test('legacy hosts resolve a workspace through Workspace.path', () => {
  const workspaceRegistry = {
    environments: {
      mainDirectory() {
        throw new Error('Harness 0.3 must not consult the environment store')
      },
    },
  }
  assert.equal(workspaceDirectory(workspaceRegistry, { path: 'C:/legacy-workspace' }), 'C:/legacy-workspace')
})

test('Harness 0.4 resolves a workspace through its default environment', () => {
  const calls = []
  const workspaceRegistry = {
    environments: {
      mainDirectory(environmentId) {
        calls.push(environmentId)
        return 'C:/environment-workspace'
      },
    },
  }
  const workspace = { defaultEnvironmentId: 'environment-1' }
  assert.equal(workspaceDirectory(workspaceRegistry, workspace), 'C:/environment-workspace')
  assert.deepEqual(calls, ['environment-1'])
})

test('a workspace without a usable directory resolves undefined instead of a partial path', () => {
  assert.equal(workspaceDirectory({}, {}), undefined)
  assert.equal(workspaceDirectory({}, { defaultEnvironmentId: 'environment-1' }), undefined)
  assert.equal(workspaceDirectory({ environments: {} }, { defaultEnvironmentId: 'environment-1' }), undefined)
  assert.equal(workspaceDirectory({}, { path: '' }), undefined)
})
