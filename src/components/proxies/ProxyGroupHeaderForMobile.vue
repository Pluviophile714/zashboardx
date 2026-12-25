<template>
  <div class="relative flex min-h-18 shrink-0 flex-col justify-between">
    <div
      class="text-md shrink-0 truncate leading-6"
      :class="proxyGroup.icon && 'pr-10'"
    >
      {{ proxyGroup.name }}
    </div>
    <div
      class="text-base-content/40 flex min-w-0 shrink-0 items-center gap-2 truncate text-[11px] leading-4"
      :class="proxyGroup.icon && 'pr-12'"
    >
      <span class="shrink-0 tracking-wider whitespace-nowrap uppercase tabular-nums">
        {{ proxyGroup.type }} · {{ proxiesCount }}
      </span>
      <ProxyGroupFilter
        v-if="displayContent"
        :group-name="name"
      />
    </div>
    <div class="flex items-center">
      <div class="flex flex-1 items-center gap-1 truncate">
        <VisibilityToggle
          v-if="manageHiddenGroup"
          :hidden="hiddenGroup"
          class="z-10"
          @mouseenter="showVisibilityTip"
          @toggle="handlerGroupToggle"
        />
        <ProxyGroupNow
          :name="proxyGroup.name"
          :mobile="true"
          :disable-chain="inChainModal"
        />
      </div>
      <button
        v-if="!inChainModal && hasNestedGroups"
        type="button"
        class="btn btn-ghost btn-sm w-9 shrink-0 p-0"
        :class="displayContent ? 'h-9 min-h-9' : 'h-8 min-h-8'"
        :aria-label="t('openGroupChain')"
        :title="t('openGroupChain')"
        @click.stop="openProxyGroupChain(name)"
      >
        <RectangleStackIcon class="h-4 w-4" />
      </button>
      <div
        v-if="!twoColumnProxyGroup || displayContent"
        class="text-base-content/40 mr-2 min-w-12 shrink-0 text-right text-xs tabular-nums"
      >
        {{ prettyBytesHelper(downloadTotal) }}/s
      </div>
      <LatencyTag
        :class="twMerge('bg-base-200/40 hover:bg-base-200/70 z-10')"
        :loading="isLatencyTesting"
        :name="proxyGroup.now"
        :group-name="proxyGroup.name"
        :latency-override="currentMetricsLatency"
        smart-fallback
        @click.stop="emit('latency-test')"
      />
    </div>
    <ProxyIcon
      v-if="proxyGroup?.icon"
      :icon="proxyGroup.icon"
      :size="40"
      :margin="0"
      class="absolute top-0 right-0"
    />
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
import { proxyMap } from '@/assembly/proxies'
import { useTooltip } from '@/composables/use-tooltip'
import { prettyBytesHelper } from '@/helper/utils'
import { manageHiddenGroup, twoColumnProxyGroup } from '@/store/settings'
import { twMerge } from 'tailwind-merge'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import VisibilityToggle from '../common/VisibilityToggle.vue'
import LatencyTag from './LatencyTag.vue'
import ProxyGroupFilter from './ProxyGroupFilter.vue'
import ProxyGroupNow from './ProxyGroupNow.vue'
import ProxyIcon from './ProxyIcon.vue'
import { RectangleStackIcon } from '@heroicons/vue/24/outline'
import { getProxyGroupMetricsLatency } from './smartOutbound'

const props = defineProps<{
  name: string
  proxiesCount: string
  isLatencyTesting: boolean
  displayContent: boolean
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
