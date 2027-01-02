<template>
  <DialogWrapper
    v-model="proxyGroupChainModalOpen"
    :title="proxyGroupChainTarget"
    :no-padding="true"
    box-class="max-w-160"
  >
    <div class="flex h-[70dvh] max-h-142 flex-col overflow-hidden">
      <div class="shrink-0 p-3 pb-0">
        <ProxyChainPath
          :proxy="proxyGroupChainTarget"
          :path="browsePath"
          :selected="selectedProxy"
          :browseable="true"
          :branch-parent="branchParent"
          :show-now-node="isCurrentPath"
          :show-latency="!isBrowseOnly"
          @update:selected="browseTo"
          @browse-children="openChildChoices"
        />
        <div
          v-if="branchParent"
          class="border-base-300/50 mt-2 flex max-h-32 flex-wrap items-center gap-1.5 overflow-y-auto border-t pt-2"
        >
          <span class="text-base-content/55 mr-1 text-xs">{{
            t('browseChildGroups', { name: branchParent })
          }}</span>
          <button
            v-for="child in branchOptions"
            :key="child"
            type="button"
            class="btn btn-xs min-h-9 max-w-full"
            :class="child === selectedProxy ? 'btn-neutral' : 'btn-ghost'"
            @click="browseInto(branchParent, child)"
          >
            <span class="truncate">{{ child }}</span>
          </button>
        </div>
        <div
          v-if="isBrowseOnly"
          class="text-warning mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
          role="status"
        >
          <span>{{ t('viewOnlyBranch') }}</span>
          <span class="text-base-content/55 break-all">{{
            t('onlineStillUses', { name: onlineRouteLabel })
          }}</span>
          <button
            v-if="canSwitchToBranch"
            type="button"
            class="btn btn-xs btn-outline min-h-8"
            @click="switchToBranch"
          >
            {{ t('switchToBranch') }}
          </button>
        </div>
      </div>
      <div
        v-if="selectedProxy"
        :key="selectedProxy"
        class="flex flex-1 flex-col overflow-y-auto"
        :class="PROXIES_PARENT_CLASS"
      >
        <ProxyGroupPanel
          :name="selectedProxy"
          :browse-only="isBrowseOnly"
          :allow-branch-selection="isBrowseOnly && !currentPath.includes(selectedProxy)"
          @drill-into="drillInto"
        />
      </div>
    </div>
  </DialogWrapper>
</template>

<script setup lang="ts">
import DialogWrapper from '@/components/common/DialogWrapper.vue'
import ProxyChainPath from '@/components/common/ProxyChainPath.vue'
import ProxyGroupPanel from '@/components/proxies/ProxyGroupPanel.vue'
import {
  closeProxyGroupChain,
  proxyGroupChainInitialChild,
  proxyGroupChainModalOpen,
  proxyGroupChainTarget,
} from '@/helper/proxy-group-chain'
import {
  getDirectChildProxyGroups,
  getProxyGroupChains,
  handlerProxySelect,
  proxyMap,
} from '@/assembly/proxies'
import { PROXIES_PARENT_CLASS } from '@/helper/utils'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { PROXY_TYPE } from '@/constant'
import {
  getFirstPathDivergence,
  isLockableAutoProxyGroup,
  isSameGroupPath,
  pathThroughChild,
  pathToGroup,
} from '@/helper/proxyGroupBrowse'

const selectedProxy = ref('')
const browsePath = ref<string[]>([])
const branchParent = ref('')
const { t } = useI18n()
const currentPath = computed(() => getProxyGroupChains(proxyGroupChainTarget.value))
const viewedPath = computed(() => pathToGroup(browsePath.value, selectedProxy.value))
const isCurrentPath = computed(() => isSameGroupPath(browsePath.value, currentPath.value))
const isBrowseOnly = computed(() => Boolean(firstDivergence.value))
const branchOptions = computed(() => getDirectChildProxyGroups(branchParent.value))
const onlineRouteLabel = computed(() => {
  const path = currentPath.value
  const last = path.at(-1)
  const leaf = last && proxyMap.value[last]?.now
  const route = leaf && leaf !== last && !path.includes(leaf) ? [...path, leaf] : path
  return route.join(' › ')
})

const browseTo = (groupName: string) => {
  const nextPath = pathToGroup(browsePath.value, groupName)
  if (nextPath === browsePath.value) return

  browsePath.value = nextPath
  selectedProxy.value = groupName
  branchParent.value = ''
}

const openChildChoices = (parentName: string) => {
  if (!getDirectChildProxyGroups(parentName).length) return
  branchParent.value = branchParent.value === parentName ? '' : parentName
}

const browseInto = (parentName: string, childName: string) => {
  if (!getDirectChildProxyGroups(parentName).includes(childName)) return
  const nextPath = pathThroughChild(browsePath.value, parentName, childName)
  if (!nextPath) return

  browsePath.value = nextPath
  selectedProxy.value = childName
  branchParent.value = ''
}

const drillInto = (childName: string) => browseInto(selectedProxy.value, childName)

const firstDivergence = computed(() => getFirstPathDivergence(viewedPath.value, currentPath.value))
const canSwitchToBranch = computed(() => {
  const divergence = firstDivergence.value
  if (!divergence) return false

  const parent = proxyMap.value[divergence.parent]
  const type = parent?.type.toLowerCase()
  return (
    (type === PROXY_TYPE.Selector || isLockableAutoProxyGroup(type)) &&
    Boolean(parent?.all?.includes(divergence.child))
  )
})

const switchToBranch = async () => {
  if (!canSwitchToBranch.value || !firstDivergence.value) return
  await handlerProxySelect(firstDivergence.value.parent, firstDivergence.value.child)
}

const resetBrowsing = () => {
  const root = proxyGroupChainTarget.value
  browsePath.value = currentPath.value.length ? currentPath.value : [root]
  selectedProxy.value = browsePath.value[1] ?? root
  branchParent.value = ''

  const child = proxyGroupChainInitialChild.value
  if (child && child !== selectedProxy.value) browseInto(root, child)
}

watch(currentPath, (path, previousPath) => {
  if (
    proxyGroupChainModalOpen.value &&
    !isSameGroupPath(path, previousPath) &&
    !firstDivergence.value &&
    browsePath.value.length > viewedPath.value.length
  ) {
    browsePath.value = path
  }
})

watch(
  [proxyGroupChainModalOpen, proxyGroupChainTarget, proxyGroupChainInitialChild],
  ([isOpen]) => {
    if (!isOpen) {
      closeProxyGroupChain()
    } else {
      resetBrowsing()
    }
  },
  { immediate: true },
)
</script>
