<template>
  <div class="relative flex w-full items-center gap-2.5 overflow-hidden">
    <ProxyName
      :name="name"
      :icon-size="proxyGroupIconSize"
      :icon-margin="proxyGroupIconMargin"
      class="text-base-content"
    />
    <span
      class="text-base-content/40 min-w-0 flex-1 truncate text-[11px] tracking-wider uppercase tabular-nums"
      @mouseenter="checkTruncation"
    >
      {{ proxyGroup.type }} · {{ proxiesCount }}
    </span>
    <ProxyGroupFilter :group-name="name" />
    <button
      v-if="!inChainModal && hasNestedGroups"
      type="button"
      class="btn btn-ghost btn-xs h-8 min-h-8 w-8 shrink-0 p-0"
      :aria-label="t('openGroupChain')"
      :title="t('openGroupChain')"
      @click.stop="openProxyGroupChain(name)"
    >
      <RectangleStackIcon class="h-4 w-4" />
    </button>
    <VisibilityToggle
      v-if="manageHiddenGroup"
      :hidden="hiddenGroup"
      @mouseenter="showVisibilityTip"
      @toggle="handlerGroupToggle"
    />
    <LatencyTag
      :class="twMerge('bg-base-200/40 hover:bg-base-200/70')"
      :loading="isLatencyTesting"
      :name="proxyGroup.now"
      :group-name="proxyGroup.name"
      :latency-override="currentMetricsLatency"
      smart-fallback
      @click.stop="emit('latency-test')"
    />
  </div>
  <div class="text-base-content/70 mt-2 flex items-center gap-2">
    <div class="flex flex-1 items-center gap-2 truncate text-sm">
      <ProxyGroupNow
        :name="name"
        :disable-chain="inChainModal"
      />
    </div>
    <div class="text-base-content/40 min-w-12 shrink-0 text-right text-xs tabular-nums">
      {{ prettyBytesHelper(downloadTotal) }}/s
    </div>
  </div>
</template>

<script setup lang="ts">
import { hiddenGroupMap } from '@/store/proxies'
import { getDirectChildProxyGroups } from '@/assembly/proxies'
import { openProxyGroupChain } from '@/helper/proxy-group-chain'
import { useKeyboardShortcuts } from '@/composables/use-keyboard'
import { KEYBOARD_SHORTCUT_ACTION } from '@/helper/keyboard'
import { getDownloadSpeedByProxyGroup } from '@/helper/proxy-group-traffic'
import { isHiddenGroup } from '@/helper'
import { checkTruncation } from '@/helper/tooltip'
import { useTooltip } from '@/composables/use-tooltip'
import { prettyBytesHelper } from '@/helper/utils'
import { proxyMap } from '@/assembly/proxies'
import { manageHiddenGroup, proxyGroupIconMargin, proxyGroupIconSize } from '@/store/settings'
import { twMerge } from 'tailwind-merge'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RectangleStackIcon } from '@heroicons/vue/24/outline'
import VisibilityToggle from '../common/VisibilityToggle.vue'
import LatencyTag from './LatencyTag.vue'
import ProxyGroupFilter from './ProxyGroupFilter.vue'
import ProxyGroupNow from './ProxyGroupNow.vue'
import ProxyName from './ProxyName.vue'
import { getProxyGroupMetricsLatency } from './smartOutbound'

const props = defineProps<{
  name: string
  proxiesCount: string
  isLatencyTesting: boolean
  inChainModal?: boolean
}>()

const emit = defineEmits<{
  'latency-test': []
}>()

const { t } = useI18n()
const { getShortcutKey } = useKeyboardShortcuts()
const { showTip } = useTooltip()
const proxyGroup = computed(() => proxyMap.value[props.name])
const hasNestedGroups = computed(() => getDirectChildProxyGroups(props.name).length > 0)
const currentMetricsLatency = computed(() => getProxyGroupMetricsLatency(proxyGroup.value.now))

const downloadTotal = computed(() => getDownloadSpeedByProxyGroup(props.name))

const hiddenGroup = computed({
  get: () => Boolean(isHiddenGroup(props.name)),
  set: (value: boolean) => {
    hiddenGroupMap.value[props.name] = value
  },
})

const visibilityToggleTip = computed(() => {
  const title = t(hiddenGroup.value ? 'showProxyGroup' : 'hideProxyGroup')
  const shortcut = getShortcutKey(KEYBOARD_SHORTCUT_ACTION.TOGGLE_MANAGE_HIDDEN_GROUP)

  return shortcut ? `${title}\n${t('manageHiddenGroupShortcutTip', { shortcut })}` : title
})

const showVisibilityTip = (e: Event) => {
  showTip(e, visibilityToggleTip.value, {
    delay: [500, 0],
    trigger: 'mouseenter',
    touch: ['hold', 500],
  })
}

const handlerGroupToggle = () => {
  hiddenGroup.value = !hiddenGroup.value
}
</script>
