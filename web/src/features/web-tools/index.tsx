import { useTranslation } from 'react-i18next'
import { PageShell } from '@/components/layout/page-shell'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  AddWebSearchSourceButton,
  WebSearchSourcesTable,
  WebToolTestButton,
} from '@/features/quota-plugins/web-search-sources'

/**
 * Web 工具页：查看当前搜索源并增删（启用 / 停用、参与聚合、排序）。
 * 列表与操作与插件设置弹框里的「搜索源」区共用同一份状态处理，
 * 状态一律以服务端返回为准。
 */
export function WebToolsPage() {
  const { t } = useTranslation()
  return (
    <PageShell
      title={t('webTools.title')}
      description={t('webTools.description')}
      actions={
        <div className='flex items-center gap-2'>
          <WebToolTestButton />
          <AddWebSearchSourceButton />
        </div>
      }
    >
      <Card>
        <CardHeader>
          <CardTitle className='text-base'>
            {t('quotaPlugins.webSearchSourcesTitle')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <WebSearchSourcesTable hideAddButton />
        </CardContent>
      </Card>
    </PageShell>
  )
}
