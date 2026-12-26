import type { PublishedModel } from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 哪些主路由模型指向这个平台。
 *
 * 判据只有一个：模型的目标里有一项的 group_name 等于平台的 id。group_name
 * 存的就是上游 id（面板上选 Provider 组时存的那个）。
 *
 * 删平台之前算这一遍，是为了在弹框里列出配置了这个平台的模型；删平台不会
 * 删这些模型。
 */
export function modelsReferencingPlatform(
  models: PublishedModel[],
  platformId: string
): PublishedModel[] {
  return models.filter((model) =>
    model.targets.some((target) => target.groupName === platformId)
  )
}
