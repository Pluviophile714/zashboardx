import { smartOrderMap, type LatencyMap } from '@/assembly/proxies'
import { isProxyAvailabilityTracked } from '@/assembly/proxies/state'
import { getProxyDisplayLatency } from '@/components/proxies/smartOutbound'
import { NOT_CONNECTED, PROXY_SORT_TYPE } from '@/constant'
import { isProxyGroup } from '@/helper'
import {
  isProxyNodeSearchMode,
  matchProxySearchKeyword,
  proxySearchKeyword,
} from '@/helper/proxy-search'
import {
  hideUnavailableProxies,
  proxyGroupFilterMap,
  proxySortType,
  useSmartGroupSort,
} from '@/store/settings'
import { computed, type ComputedRef } from 'vue'

export function useRenderProxyList(proxies: ComputedRef<string[]>, groupName?: string) {
  const latencyMap = computed(() => {
    const latencies: LatencyMap = new Map()
    for (const name of proxies.value) {
      if (isProxyAvailabilityTracked(name)) {
        const delay = getProxyDisplayLatency(name, groupName)?.delay
        latencies.set(name, delay !== undefined && delay > NOT_CONNECTED ? delay : NOT_CONNECTED)
      }
    }
    return latencies
  })

  const renderProxies = computed(() => {
    const filtered = filterProxies(proxies.value, groupName, latencyMap.value)

    return sortProxies(filtered, groupName, latencyMap.value)
  })

  const proxiesCount = computed(() => {
    const latencies = latencyMap.value
    let available = 0

    for (const proxy of renderProxies.value) {
      if ((latencies.get(proxy) ?? NOT_CONNECTED) > NOT_CONNECTED) {
        available++
      }
    }

    return `${available}/${latencies.size}`
  })

  return { renderProxies, proxiesCount, latencyMap }
}

const filterProxies = (
  proxies: string[],
  groupName: string | undefined,
  latencyMap: LatencyMap,
) => {
  let result = proxies

  if (hideUnavailableProxies.value) {
    result = result.filter((name) => isProxyGroup(name) || latencyMap.get(name) !== NOT_CONNECTED)
  }

  if (isProxyNodeSearchMode.value && proxySearchKeyword.value) {
    const keyword = proxySearchKeyword.value
    result = result.filter((name) => matchProxySearchKeyword(name, keyword))
  }

  const groupKeyword = groupName ? proxyGroupFilterMap.value[groupName] : ''
  if (groupKeyword) {
    result = result.filter((name) => matchProxySearchKeyword(name, groupKeyword))
  }

  return result
}

const sortProxies = (proxies: string[], groupName: string | undefined, latencyMap: LatencyMap) => {
  if (groupName && useSmartGroupSort.value && smartOrderMap.value[groupName]) {
    return sortBySmartOrder(proxies, smartOrderMap.value[groupName])
  }

  if (proxySortType.value === PROXY_SORT_TYPE.DEFAULT) {
    return proxies
  }

  const groups: string[] = []
  const nodes: string[] = []
  proxies.forEach((proxy) => {
    ;(isProxyGroup(proxy) ? groups : nodes).push(proxy)
  })

  const sortType = proxySortType.value
  const sortFunc = getSortFunc(sortType, latencyMap)
  if (sortType === PROXY_SORT_TYPE.LATENCY_ASC || sortType === PROXY_SORT_TYPE.LATENCY_DESC) {
    const measuredGroups = groups.filter((name) => latencyMap.has(name)).sort(sortFunc)
    let next = 0
    return groups
      .map((name) => (latencyMap.has(name) ? measuredGroups[next++] : name))
      .concat(nodes.sort(sortFunc))
  }
  return groups.concat(nodes.sort(sortFunc))
}

const sortBySmartOrder = (proxies: string[], orderMap: Record<string, number>) => {
  return [...proxies].sort((a, b) => {
    const ia = orderMap[a] ?? Number.MAX_SAFE_INTEGER
    const ib = orderMap[b] ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })
}

const getSortFunc = (sortType: PROXY_SORT_TYPE, latencyMap: LatencyMap) => {
  const latencyFor = (name: string) => {
    const latency = latencyMap.get(name) ?? NOT_CONNECTED

    return latency > NOT_CONNECTED ? latency : Infinity
  }
  switch (sortType) {
    case PROXY_SORT_TYPE.NAME_ASC:
      return (a: string, b: string) => a.localeCompare(b)
    case PROXY_SORT_TYPE.NAME_DESC:
      return (a: string, b: string) => b.localeCompare(a)
    case PROXY_SORT_TYPE.LATENCY_ASC:
      return (a: string, b: string) => latencyFor(a) - latencyFor(b)
    case PROXY_SORT_TYPE.LATENCY_DESC:
      return (a: string, b: string) => latencyFor(b) - latencyFor(a)
    default:
      return undefined
  }
}
