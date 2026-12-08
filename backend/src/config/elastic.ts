import { Client } from '@elastic/elasticsearch'
import { env } from './env'

// Elasticsearch is optional: without ELASTICSEARCH_URL, search falls back to Postgres
export const elastic = env.ELASTICSEARCH_URL
  ? new Client({ node: env.ELASTICSEARCH_URL })
  : null
