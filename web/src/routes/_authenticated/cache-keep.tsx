import { createFileRoute } from '@tanstack/react-router'
import { CacheKeepPage } from '@/features/cache-keep'

export const Route = createFileRoute('/_authenticated/cache-keep')({
  component: CacheKeepPage,
})
