import { ModelRuntime } from '@free-creation/model-runtime'
import { CustomHttpValidationAdapter } from './custom-http-validation-adapter'
import { DreaminaValidationAdapter } from './dreamina-validation-adapter'
import { HttpValidationAdapter } from './http-validation-adapter'
import { SqliteModelHost } from './sqlite-model-host'
import { ViduValidationAdapter } from './vidu-validation-adapter'

/** One application-owned runtime shared by validation and feature execution. */
export function createDesktopModelRuntime(host: SqliteModelHost): ModelRuntime {
  const runtime = new ModelRuntime({ ports: { configuration: host, secrets: host, validations: host, tasks: host, artifacts: host, voices: host } })
  runtime.register(new HttpValidationAdapter())
  runtime.register(new CustomHttpValidationAdapter())
  runtime.register(new ViduValidationAdapter())
  runtime.register(new DreaminaValidationAdapter(host))
  return runtime
}
