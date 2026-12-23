import { createFileRoute } from '@tanstack/react-router'
import { WebToolsPage } from '@/features/web-tools'

export const Route = createFileRoute('/_authenticated/web-tools')({
  component: WebToolsPage,
})
