import { defineEndpoint as importedDefineEndpoint } from '../../../../../src/runtime'

defineEndpoint({ authorization: 'public', handler: () => true })

// @ts-expect-error the module option requires a declaration for server auto-imports
defineEndpoint({ handler: () => true })
// @ts-expect-error the module option also applies when the helper is imported directly
importedDefineEndpoint({ handler: () => true })
const publicGet = { authorization: 'public', handler: () => true } as const
const undeclaredPost = { handler: () => true }
// @ts-expect-error declaring one method public does not exempt the other methods
defineEndpoint({ get: publicGet, post: undeclaredPost })
