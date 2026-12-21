import { useRef, useState } from 'react'
import {
  MessageSquare,
  Layers,
  Settings,
  FolderOpen,
  FolderSync,
} from 'lucide-react'
import { useT } from '@/i18n'
import { ToolboxFolderIcon } from '@/features/operations/ToolboxIcons'
import { SettingsDialog } from '@/features/settings/SettingsDialog'

interface SidebarProps {
  activeTab: string
  isContentVisible?: boolean
  onTabChange: (tab: string) => void
  showChat: boolean
  onToggleChat: () => void
}

/**
 * Left sidebar with icon-based navigation tabs.
 * Compact mode: 52px wide, icon only.
 */
export function Sidebar({
  activeTab,
  isContentVisible = true,
  onTabChange,
  showChat,
  onToggleChat,
}: SidebarProps) {
  const t = useT()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsTriggerRef = useRef<HTMLButtonElement>(null)

  const sidebarTabs = [
    { id: 'files', icon: FolderOpen, label: t.sidebar.files },
    { id: 'layers', icon: Layers, label: t.sidebar.layers },
    { id: 'operations', icon: ToolboxFolderIcon, label: t.sidebar.operations },
    { id: 'settings', icon: Settings, label: t.sidebar.settings },
  ]

  return (
    <aside data-map-occluder="left" className="relative z-40 h-full w-[var(--sidebar-width)] shrink-0 px-[5px] py-1.5 select-none">
      <nav className="sidebar-dock-glass flex h-full flex-col items-center rounded-2xl py-1.5">
        {/* Navigation tabs */}
        <div className="flex flex-col gap-1 flex-1">
          {sidebarTabs.map((tab) => {
            const isSettings = tab.id === 'settings'
            const isActive = isSettings ? settingsOpen : activeTab === tab.id && isContentVisible
            return (
              <button
                key={tab.id}
                ref={isSettings ? settingsTriggerRef : undefined}
                onClick={() => isSettings ? setSettingsOpen(true) : onTabChange(tab.id)}
                className={`
                  sidebar-dock-button relative flex h-9 w-9 items-center justify-center rounded-xl
                  ${isActive
                    ? 'sidebar-dock-selected'
                    : ''
                  }
                `}
                title={tab.label}
                aria-label={tab.label}
                aria-pressed={isActive}
                aria-haspopup={isSettings ? 'dialog' : undefined}
              >
                <tab.icon className="w-[18px] h-[18px]" strokeWidth={isActive ? 2.2 : 1.8} />

              </button>
            )
          })}
        </div>

        {/* Bottom: Switch Project + Chat shortcut */}
        <button
          onClick={() => window.electronAPI?.switchProject?.()}
          className="sidebar-dock-button mb-1 flex h-9 w-9 items-center justify-center rounded-xl"
          title={t.sidebar.switchProject}
        >
          <FolderSync className="w-[18px] h-[18px]" strokeWidth={1.8} />
        </button>
        <button
          onClick={onToggleChat}
          className={`sidebar-dock-button flex h-9 w-9 items-center justify-center rounded-xl ${showChat ? 'sidebar-dock-selected' : ''}`}
          title={showChat ? t.sidebar.hideChat : t.sidebar.showChat}
          aria-pressed={showChat}
        >
          <MessageSquare className="w-[18px] h-[18px]" strokeWidth={showChat ? 2.2 : 1.8} />
        </button>
      </nav>
      {settingsOpen && <SettingsDialog triggerRef={settingsTriggerRef} onClose={() => setSettingsOpen(false)} />}
    </aside>
  )
}
