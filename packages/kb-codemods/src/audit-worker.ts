import { parentPort, workerData } from 'node:worker_threads'
import { auditSide } from './audit.ts'
import type { Options } from './codemod.ts'
import type { Files } from './layout.ts'

const { files, opts, gold } = workerData as { files: Files; opts: Options; gold: string[] | null }
parentPort?.postMessage(auditSide(files, opts, gold))
