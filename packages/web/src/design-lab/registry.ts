import { createDesignLabRegistry } from './contract'
import { contactDirection } from './directions/contact'
import { currentWorkspaceDirection } from './directions/current-workspace'
import { folioDirection } from './directions/folio'
import { haloDirection } from './directions/halo'

/**
 * The design-lab directions, in lab order. To add one, import it and add it to `directions`; the
 * contract checks it when this module loads. The control is today's owner workspace.
 *
 * Server pages read this registry for ids and metadata, so each direction's definition lives in a
 * plain module (`directions/<id>/index.ts`) and only its views are client components.
 */
export const designLabRegistry = createDesignLabRegistry({
  controlId: currentWorkspaceDirection.id,
  directions: [currentWorkspaceDirection, folioDirection, contactDirection, haloDirection],
})
