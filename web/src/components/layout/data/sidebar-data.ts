import {
  Boxes,
  CircleDollarSign,
  Server,
  LayoutDashboard,
  Layers,
  PlugZap,
  Settings2,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import { type SidebarData } from '../types'

export const sidebarData: SidebarData = {
  navGroups: [
    {
      title: 'shell.navOverview',
      items: [
        {
          title: 'shell.navOverview',
          url: '/',
          icon: LayoutDashboard,
        },
      ],
    },
    {
      title: 'shell.navGateway',
      items: [
        {
          title: 'shell.navPlatforms',
          url: '/upstreams',
          icon: Boxes,
        },
        {
          title: 'shell.navMcp',
          url: '/mcp',
          icon: Server,
        },
        {
          title: 'shell.navPlugins',
          url: '/quota-plugins',
          icon: PlugZap,
        },
        {
          title: 'shell.navQuotas',
          url: '/balance',
          icon: Wallet,
        },
        {
          title: 'shell.navUsage',
          url: '/usage',
          icon: CircleDollarSign,
        },
        {
          title: 'shell.navErrors',
          url: '/errors',
          icon: TriangleAlert,
        },
        {
          title: 'shell.navModels',
          url: '/models',
          icon: Layers,
        },
        {
          title: 'shell.navConfig',
          url: '/config',
          icon: Settings2,
        },
      ],
    },
  ],
}
