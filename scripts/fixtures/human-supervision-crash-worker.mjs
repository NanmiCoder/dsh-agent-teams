// Trusted crash-injection fixture for t10 supervision durability.
// Commits a real pause intent through the public API, reports it, then stays
// alive until the parent forcibly terminates this process. No signal handlers:
// there is no graceful cleanup opportunity for in-memory state.
import { beginPauseMember } from '../../lib/human-supervision.js'
const [root, teamId] = process.argv.slice(2)
if (!root || !teamId) { process.stderr.write('usage: worker <stateRoot> <teamId>\n'); process.exit(64) }
const result = await beginPauseMember(root, teamId, { expectedRevision: 0, requestId: 'crash-pause', memberName: 'alice', reason: 'durable pause before forced termination' }, { actor: 'human:crash-test', now: 9000 })
process.stdout.write(JSON.stringify({ pid: process.pid, result }) + '\n')
setInterval(() => {}, 1000)
