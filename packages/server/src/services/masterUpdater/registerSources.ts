// Side-effect imports of every module that registers a master override source.
//
// `sources.ts` keeps only the registry; the source modules register themselves
// at import time. Anything that builds the overlay without booting the server
// (the `master:overlay` CLI) must import this module so the registry is not
// empty. Add every new source module here as well.
import '../race/plugin.ts';
import './activityLocks.ts';
