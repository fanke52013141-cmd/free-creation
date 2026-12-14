import { ModelRuntime } from '@free-creation/model-runtime'
import { DreaminaValidationAdapter } from './dreamina-validation-adapter'
import { HttpValidationAdapter } from './http-validation-adapter'
import { SqliteModelHost } from './sqlite-model-host'
import { ViduValidationAdapter } from './vidu-validation-adapter'

/** One application-owned runtime shared by validation and future feature executors. */
export function createDesktopModelRuntime(host: SqliteModelHost): ModelRuntime {
  const runtime = new ModelRuntime({ ports: { configuration: host, secrets: host, validations: host, tasks: host, artifacts: host, voices: host } })
  runtime.register(new HttpValidationAdapter())
  runtime.register(new ViduValidationAdapter())
  runtime.register(new DreaminaValidationAdapter(host))
  return runtime
}
