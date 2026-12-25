import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useDeletePlatform } from '@/features/open-platforms/api'
import { modelsReferencingPlatform } from '@/features/open-platforms/platform-references'
import { usePublishedModels } from '@/features/models/api'
import { describeErrorText } from '@/lib/errors'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'

export function DeletePlatformButton({ platform }: { platform: Upstream }) {
  const { t } = useTranslation()
  const published = usePublishedModels()
  const deletePlatform = useDeletePlatform()
  const [open, setOpen] = useState(false)

  const scanFailed = published.isError
  const scanned = published.isSuccess
  const referencing = scanned
    ? modelsReferencingPlatform(published.data.models, platform.id)
    : []

  return (
    <>
      <span className='inline-flex flex-col items-end gap-0.5'>
        <Button
          size='icon-sm'
          variant='ghost'
          className='text-destructive hover:text-destructive'
          disabled={!scanned}
          aria-label={t('openPlatforms.delete')}
          title={t('openPlatforms.delete')}
          onClick={() => setOpen(true)}
        >
          <Trash2 />
        </Button>
        {!scanned && !scanFailed ? (
          <span className='text-xs text-muted-foreground'>
            {t('openPlatforms.deleteScanning')}
          </span>
        ) : null}
        {scanFailed ? (
          <span className='flex items-center gap-1'>
            <span className='max-w-64 text-xs text-destructive'>
              {t('openPlatforms.deleteScanFailed', {
                message: describeErrorText(published.error, t),
              })}
            </span>
            <Button
              size='xs'
              variant='outline'
              onClick={() => {
                void published.refetch()
              }}
            >
              {t('openPlatforms.retry')}
            </Button>
          </span>
        ) : null}
      </span>

      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('openPlatforms.deleteTitle', {
                name: platform.label || platform.id,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('openPlatforms.deleteDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {referencing.length > 0 ? (
            <div className='grid gap-1'>
              <p className='text-sm font-medium'>
                {t('openPlatforms.deleteModelsHeading')}
              </p>
              <ul className='grid gap-0.5'>
                {referencing.map((model) => (
                  <li key={model.id} className='text-xs'>
                    <span className='font-mono'>{model.id}</span>
                    {model.displayName ? (
                      <span className='text-muted-foreground'>
                        {` · ${model.displayName}`}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('openPlatforms.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant='destructive'
              onClick={() => deletePlatform.mutate({ id: platform.id })}
            >
              {t('openPlatforms.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
