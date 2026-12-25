import { ref } from 'vue'

export const proxyGroupChainTarget = ref('')
export const proxyGroupChainInitialChild = ref('')
export const proxyGroupChainModalOpen = ref(false)

export const openProxyGroupChain = (groupName: string, childName = '') => {
  proxyGroupChainTarget.value = groupName
  proxyGroupChainInitialChild.value = childName
  proxyGroupChainModalOpen.value = true
}

export const closeProxyGroupChain = () => {
  proxyGroupChainModalOpen.value = false
  proxyGroupChainTarget.value = ''
  proxyGroupChainInitialChild.value = ''
}
