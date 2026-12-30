export type ProxyGroupBrowseAction = 'drill' | 'select' | 'ignore'

export const resolveProxyGroupBrowseAction = (
  parentType: string | undefined,
  isGroup: boolean,
  browseOnly: boolean,
  allowBranchSelection = false,
): ProxyGroupBrowseAction => {
  const type = parentType?.toLowerCase()
  if (isGroup && type === 'fallback' && (!browseOnly || allowBranchSelection)) {
    return 'select'
  }
  if (browseOnly) return isGroup ? 'drill' : 'ignore'
  if (isGroup && type !== 'selector') return 'drill'
  return 'select'
}

export const pathToGroup = (path: string[], groupName: string) => {
  const index = path.indexOf(groupName)
  return index < 0 ? path : path.slice(0, index + 1)
}

export const pathThroughChild = (path: string[], parentName: string, childName: string) => {
  const index = path.indexOf(parentName)
  const ancestors = path.slice(0, index + 1)
  return index < 0 || ancestors.includes(childName) ? null : [...ancestors, childName]
}

export const getFirstPathDivergence = (path: string[], activePath: string[]) => {
  const index = path.findIndex((name, position) => name !== activePath[position])
  return index > 0 && path[index] ? { parent: path[index - 1], child: path[index] } : null
}

export const isSameGroupPath = (path: string[], activePath: string[]) =>
  path.length === activePath.length && path.every((name, index) => name === activePath[index])
