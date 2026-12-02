#!/usr/bin/env node
// Background sender for live records, started detached by hook.mjs. Exits quietly.
import { runSender } from './lib/live.mjs';
runSender().catch(() => {}).finally(() => process.exit(0));
