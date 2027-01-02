<template>
  <SettingItem :setting-key="PROXIES_ITEM_KEYS.autoUnlockEnabled">
    <div class="setting-item-label">
      <span>{{ $t('autoUnlockEnabled') }}</span>
      <QuestionMarkCircleIcon
        class="h-4 w-4 shrink-0"
        @mouseenter="autoUnlockTip"
      />
      <span
        v-if="!loading && !autoUnlockAvailable"
        class="text-xs opacity-60"
      >
        {{ $t('autoUnlockUnavailable') }}
      </span>
    </div>
    <div class="flex shrink-0 items-center gap-2">
      <button
        v-if="autoUnlockAvailable"
        type="button"
        class="btn btn-sm"
        @click="openDetails"
      >
        {{ $t('autoUnlockDetails') }}
      </button>
      <input
        type="checkbox"
        class="toggle"
        :aria-label="$t('autoUnlockEnabled')"
        :checked="autoUnlockStatus?.enabled ?? false"
        :disabled="!autoUnlockAvailable || saving"
        @change="toggleEnabled"
      />
    </div>
  </SettingItem>

  <DialogWrapper
    v-model="dialogVisible"
    :title="$t('autoUnlockDetails')"
  >
    <div class="flex flex-col gap-4 text-sm break-words">
      <div class="flex items-center justify-end">
        <button
          type="button"
          class="btn btn-sm"
          :disabled="loading || saving"
          @click="refresh"
        >
          {{ $t('autoUnlockRefresh') }}
        </button>
      </div>
      <p v-if="!autoUnlockStatus">{{ $t('autoUnlockUnavailable') }}</p>
      <template v-else>
        <section class="space-y-2">
          <h3 class="font-semibold">{{ $t('autoUnlockTrackedGroups') }}</h3>
          <p
            v-if="!autoUnlockStatus.trackedGroups.length"
            class="opacity-65"
          >
            {{ $t('autoUnlockNoTrackedGroups') }}
          </p>
          <ul
            v-else
            class="space-y-2"
          >
            <li
              v-for="group in autoUnlockStatus.trackedGroups"
              :key="group.groupName"
              class="bg-base-200 rounded-lg p-3"
            >
              <div class="font-medium">{{ group.groupName }} · {{ group.groupType }}</div>
              <div>{{ $t('autoUnlockFixedMember') }} · {{ group.fixedMember }}</div>
              <div>{{ $t('autoUnlockResolvedTarget') }} · {{ group.resolvedTarget ?? '—' }}</div>
              <div class="opacity-75">
                {{ $t(statusLabels[group.status]) }} ·
                {{
                  $t('autoUnlockFailureCount', {
                    count: group.consecutiveFailures,
                    threshold: autoUnlockStatus.failureThreshold,
                  })
                }}
              </div>
            </li>
          </ul>
        </section>
        <section class="space-y-2">
          <h3 class="font-semibold">{{ $t('autoUnlockRecentEvents') }}</h3>
          <p
            v-if="!autoUnlockStatus.recentEvents.length"
            class="opacity-65"
          >
            {{ $t('autoUnlockNoEvents') }}
          </p>
          <ul
            v-else
            class="space-y-2"
          >
            <li
              v-for="event in autoUnlockStatus.recentEvents"
              :key="event.id"
              class="bg-base-200 rounded-lg p-3"
            >
              <div class="flex flex-wrap items-baseline justify-between gap-x-2">
                <span class="font-medium">{{ event.groupName }}</span>
                <time
                  :datetime="event.timestamp"
                  class="text-xs opacity-65"
                >
                  {{ new Date(event.timestamp).toLocaleString(locale) }}
                </time>
              </div>
              <div>{{ $t('autoUnlockFixedMember') }} · {{ event.fixedMember }}</div>
              <div>{{ $t('autoUnlockResolvedTarget') }} · {{ event.resolvedTarget }}</div>
              <div>
                {{ $t('autoUnlockAlternative') }} · {{ event.healthyAlternative }}
                <template v-if="event.healthyAlternativeTarget !== event.healthyAlternative">
                  → {{ event.healthyAlternativeTarget }}
                </template>
              </div>
            </li>
          </ul>
        </section>
      </template>
    </div>
  </DialogWrapper>
</template>

<script setup lang="ts">
import type { AutoUnlockTrackedGroup } from '@/api/metricsHelper'
import DialogWrapper from '@/components/common/DialogWrapper.vue'
import SettingItem from '@/components/settings/SettingItem.vue'
import { useTooltip } from '@/composables/use-tooltip'
import { PROXIES_ITEM_KEYS } from '@/config/settings-items'
import { showNotification } from '@/helper/notification'
import {
  autoUnlockAvailable,
  autoUnlockStatus,
  refreshAutoUnlockStatus,
  setAutoUnlockEnabled,
} from '@/store/proxyMetrics'
import { QuestionMarkCircleIcon } from '@heroicons/vue/24/outline'
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const { locale, t } = useI18n()
const { showTip } = useTooltip()
const loading = ref(true)
const saving = ref(false)
const dialogVisible = ref(false)
const statusLabels: Record<AutoUnlockTrackedGroup['status'], string> = {
  unknown: 'autoUnlockStatusUnknown',
  healthy: 'autoUnlockStatusHealthy',
  failing: 'autoUnlockStatusFailing',
  blocked_no_alternative: 'autoUnlockStatusNoAlternative',
  cooldown: 'autoUnlockStatusCooldown',
}

const autoUnlockTip = (event: Event) =>
  showTip(event, t('autoUnlockTip', { threshold: autoUnlockStatus.value?.failureThreshold ?? 3 }))

const refresh = async () => {
  loading.value = true
  try {
    await refreshAutoUnlockStatus()
  } finally {
    loading.value = false
  }
}

const openDetails = () => {
  dialogVisible.value = true
  void refresh()
}

const toggleEnabled = async (event: Event) => {
  const input = event.target as HTMLInputElement
  const enabled = input.checked
  input.checked = autoUnlockStatus.value?.enabled ?? false
  saving.value = true
  try {
    if (!(await setAutoUnlockEnabled(enabled))) {
      showNotification({ content: 'autoUnlockSaveFailed', type: 'alert-error' })
    }
  } finally {
    saving.value = false
  }
}

onMounted(refresh)
</script>
