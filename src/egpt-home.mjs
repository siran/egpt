// egpt-home.mjs — the profile root: ~/.egpt, or EGPT_HOME so several nodes can share a machine.
// Read once at load: set it before launching. Imports only node builtins, so any module can use it.
import { homedir } from 'node:os';
import { join } from 'node:path';

export const EGPT_HOME = process.env.EGPT_HOME || join(homedir(), '.egpt');
