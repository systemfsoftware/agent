import { docsLoader } from '@astrojs/starlight/loaders'
import { docsSchema } from '@astrojs/starlight/schema'
import { type CollectionConfig, defineCollection } from 'astro/content/config'

export const collections: {
  docs: CollectionConfig<ReturnType<ReturnType<typeof docsSchema<never>>>>
} = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
}
