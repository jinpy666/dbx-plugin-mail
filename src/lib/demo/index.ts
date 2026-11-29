/**
 * 演示模式入口（仅 `?demo=1` 且没有宿主 Sidecar 时启用）
 *
 * 原单文件拆分为按域模块：data（基础 fixture 与共享 helper）、bootstrap、mail、
 * compose、account、settings、rules。本文件保留 demoEnabled 导出与
 * demoInvoke(method, params) 入口，按域分发到各模块，行为与拆分前的 switch
 * 完全一致。
 */

import {
  demoIdentityList, demoIdentitySave, demoIdentityDelete, demoIdentityDefault,
  demoSignatureList, demoSignatureSave, demoSignatureDelete,
  demoSnippetList, demoSnippetSave, demoSnippetDelete, demoSnippetUse,
} from './identity'
import {
  demoServerRulesStatus, demoPutRulesOnServer, demoRuleFromMessage, demoRuleFromThread,
} from './serverRules'
import {
  demoMailSearch, demoMailSearchServer, demoSearchSavedCounts, demoSearchMoveSaved,
} from './search'
import { feedbackHandlers } from './feedback'
import { aiHandlers } from './ai'
import {
  demoAgentAccess, demoAgentAccessSet, demoAgentActivity, demoAgentUndo, demoAgentActivityClear,
} from './agent'
import './calendar'
import { calendarHandlers } from './calendar'
import { pgpHandlers } from './pgp'
import {
  demoContactList, demoContactSave, demoContactDelete, demoContactSuggest, demoContactAutocomplete,
  demoContactPhoto, demoContactImportPreview, demoContactImport, demoContactExport, demoContactResolve,
  demoContactConnections, demoContactConnect, demoContactConnectStatus, demoContactDisconnect,
  demoContactSetEnabled, demoContactAddressbooks, demoContactClearSuggestions,
} from './contactsView'
import {
  demoStorageStats, demoStorageSnapshot, demoStorageCleanup, demoStorageCleanupSet, demoStorageCleanupRun,
  demoExportMail,
} from './storage'
import {
  demoAccountFolderRoles, demoAccountFolderRoleSet, demoAccountNetwork, demoAccountNetworkSet,
  demoAccountNetworkCheck, demoAccountAutoReply, demoAccountAutoReplySet, demoAccountAutoReplyCheck,
  demoAccountImportPreview, demoAccountImport,
} from './account'
import { delay } from './data'
import { bootstrap } from './bootstrap'
import {
  demoAccountPresets,
  demoAccountTest,
  demoAccountAdd,
  demoAccountUpdate,
  demoAccountRemove,
  demoAccountSettingsGet,
  demoAccountSettingsSet,
  demoAccountDiscover,
} from './account'
import {
  demoSearchSaved,
  demoSearchSave,
  demoSearchDelete,
  demoMailboxList,
  demoMailboxCreate,
  demoMailboxRename,
  demoMailboxDelete,
  demoMailboxHidden,
  demoMailboxSynced,
  demoLabelList,
  demoLabelSave,
  demoLabelDelete,
  demoAssignLabels,
  demoUnsubscribeOffer,
  demoUnsubscribeRun,
  demoBlockOffer,
  demoBlockSender,
  demoUnblock,
  demoSyncNow,
  demoSyncStatus,
  demoMailList,
  demoMailThread,
  demoMailOpen,
  demoMailFlags,
  demoMailMove,
  demoMailPart,
  demoMailExport,
  demoMailImport,
  demoFetchImage,
  demoContactsList,
} from './mail'
import {
  demoComposeSend,
  demoDraftList,
  demoDraftSave,
  demoDraftDelete,
  demoOutboxList,
  demoOutboxCancel,
  demoOutboxRetry,
  demoOutboxDelete,
  demoFsDirs,
  demoFsFiles,
  demoFsReadFile,
  demoFsSaveUpload,
  demoFsDefaultDir,
  demoFsSaveAttachment,
} from './compose'
import { demoSettingsGet, demoSettingsSet } from './settings'
import {
  demoRulesList,
  demoRuleSave,
  demoRuleDelete,
  demoRuleEnabled,
  demoRuleReorder,
  demoRuleMatches,
  demoRuleRun,
} from './rules'

export const demoEnabled =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('demo')

export function demoInvoke(method: string, rawParams: unknown): Promise<unknown> {
  const params = (rawParams ?? {}) as Record<string, unknown>
  const feedbackHandler = feedbackHandlers[method]
  if (feedbackHandler) return feedbackHandler(params)
  const aiHandler = aiHandlers[method]
  if (aiHandler) return aiHandler(params)
  const calendarHandler = calendarHandlers[method]
  if (calendarHandler) return calendarHandler(params)
  const pgpHandler = pgpHandlers[method]
  if (pgpHandler) return pgpHandler(params)
  switch (method) {

    case 'ping':
      return Promise.resolve({ ok: true, version: '0.1.4' })
    case 'app/bootstrap':
      return delay(bootstrap(), 80)
    case 'app/info':
      return Promise.resolve({
        version: '0.1.4',
        dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\dbx-mail',
        vault: 'keyring',
        platform: 'windows',
      })

    case 'identity/list':
      return demoIdentityList(params)
    case 'identity/save':
      return demoIdentitySave(params)
    case 'identity/delete':
      return demoIdentityDelete(params)
    case 'identity/default':
      return demoIdentityDefault(params)
    case 'signature/list':
      return demoSignatureList(params)
    case 'signature/save':
      return demoSignatureSave(params)
    case 'signature/delete':
      return demoSignatureDelete(params)
    case 'snippet/list':
      return demoSnippetList()
    case 'snippet/save':
      return demoSnippetSave(params)
    case 'snippet/delete':
      return demoSnippetDelete(params)
    case 'snippet/use':
      return demoSnippetUse(params)
    case 'rules/serverStatus':
      return demoServerRulesStatus(params)
    case 'rules/putOnServer':
      return demoPutRulesOnServer(params)
    case 'rules/fromMessage':
      return demoRuleFromMessage(params)
    case 'rules/fromThread':
      return demoRuleFromThread(params)
    case 'mail/search':
      return demoMailSearch(params)
    case 'mail/searchServer':
      return demoMailSearchServer(params)
    case 'search/savedCounts':
      return demoSearchSavedCounts()
    case 'search/moveSaved':
      return demoSearchMoveSaved(params)
    case 'contact/list':
      return demoContactList(params)
    case 'contact/save':
      return demoContactSave(params)
    case 'contact/delete':
      return demoContactDelete(params)
    case 'contact/suggest':
      return demoContactSuggest(params)
    case 'contact/autocomplete':
      return demoContactAutocomplete(params)
    case 'contact/photo':
      return demoContactPhoto(params)
    case 'contact/importPreview':
      return demoContactImportPreview(params)
    case 'contact/import':
      return demoContactImport(params)
    case 'contact/export':
      return demoContactExport(params)
    case 'contact/resolve':
      return demoContactResolve(params)
    case 'contact/connections':
      return demoContactConnections()
    case 'contact/connect':
      return demoContactConnect(params)
    case 'contact/connectStatus':
      return demoContactConnectStatus(params)
    case 'contact/disconnect':
      return demoContactDisconnect(params)
    case 'contact/setEnabled':
      return demoContactSetEnabled(params)
    case 'contact/addressbooks':
      return demoContactAddressbooks(params)
    case 'contact/clearSuggestions':
      return demoContactClearSuggestions()
    case 'storage/stats':
      return demoStorageStats()
    case 'storage/snapshot':
      return demoStorageSnapshot(params)
    case 'storage/cleanup':
      return demoStorageCleanup()
    case 'storage/cleanupSet':
      return demoStorageCleanupSet(params)
    case 'storage/cleanupRun':
      return demoStorageCleanupRun()
    case 'account/exportMail':
      return demoExportMail(params)
    case 'account/folderRoles':
      return demoAccountFolderRoles(params)
    case 'account/folderRoleSet':
      return demoAccountFolderRoleSet(params)
    case 'account/network':
      return demoAccountNetwork(params)
    case 'account/networkSet':
      return demoAccountNetworkSet(params)
    case 'account/networkCheck':
      return demoAccountNetworkCheck()
    case 'account/autoReply':
      return demoAccountAutoReply(params)
    case 'account/autoReplySet':
      return demoAccountAutoReplySet(params)
    case 'account/autoReplyCheck':
      return demoAccountAutoReplyCheck(params)
    case 'account/importPreview':
      return demoAccountImportPreview(params)
    case 'account/import':
      return demoAccountImport(params)
    case 'agent/access':
      return demoAgentAccess()
    case 'agent/accessSet':
      return demoAgentAccessSet(params)
    case 'agent/activity':
      return demoAgentActivity(params)
    case 'agent/undo':
      return demoAgentUndo(params)
    case 'agent/activityClear':
      return demoAgentActivityClear()
    case 'account/presets':
      return demoAccountPresets()
    case 'account/test':
      return demoAccountTest()
    case 'account/add':
      return demoAccountAdd(params)
    case 'account/update':
      return demoAccountUpdate(params)
    case 'account/remove':
      return demoAccountRemove(params)
    case 'search/saved':
      return demoSearchSaved()
    case 'search/save':
      return demoSearchSave(params)
    case 'search/delete':
      return demoSearchDelete(params)
    case 'account/settings':
      return demoAccountSettingsGet()
    case 'account/settingsSet':
      return demoAccountSettingsSet(params)
    case 'account/discover':
      return demoAccountDiscover()
    case 'mailbox/list':
      return demoMailboxList(params)
    case 'mailbox/create':
      return demoMailboxCreate(params)
    case 'mailbox/rename':
      return demoMailboxRename(params)
    case 'mailbox/delete':
      return demoMailboxDelete(params)
    case 'mailbox/hidden':
      return demoMailboxHidden(params)
    case 'mailbox/synced':
      return demoMailboxSynced(params)
    case 'rules/list':
      return demoRulesList()
    case 'rules/save':
      return demoRuleSave(params)
    case 'rules/delete':
      return demoRuleDelete(params)
    case 'rules/enabled':
      return demoRuleEnabled(params)
    case 'rules/reorder':
      return demoRuleReorder(params)
    case 'rules/matches':
      return demoRuleMatches(params)
    case 'rules/run':
      return demoRuleRun(params)
    case 'label/list':
      return demoLabelList()
    case 'label/save':
      return demoLabelSave(params)
    case 'label/delete':
      return demoLabelDelete(params)
    case 'mail/labels':
      return demoAssignLabels(params)
    case 'unsubscribe/offer':
      return demoUnsubscribeOffer()
    case 'unsubscribe/run':
      return demoUnsubscribeRun()
    case 'block/offer':
      return demoBlockOffer(params)
    case 'block/sender':
      return demoBlockSender(params)
    case 'block/unblock':
      return demoUnblock()
    case 'sync/now':
      return demoSyncNow()
    case 'sync/status':
      return demoSyncStatus()
    case 'mail/list':
      return demoMailList(params)
    case 'mail/thread':
      return demoMailThread(params)
    case 'mail/open':
      return demoMailOpen(params)
    case 'mail/flags':
      return demoMailFlags(params)
    case 'mail/move':
      return demoMailMove(params)
    case 'mail/part':
      return demoMailPart(params)
    case 'mail/export':
      return demoMailExport()
    case 'mail/import':
      return demoMailImport()
    case 'mail/fetchImage':
      return demoFetchImage()
    case 'compose/send':
      return demoComposeSend(params)
    case 'draft/list':
      return demoDraftList()
    case 'draft/save':
      return demoDraftSave(params)
    case 'draft/delete':
      return demoDraftDelete(params)
    case 'outbox/list':
      return demoOutboxList()
    case 'outbox/cancel':
      return demoOutboxCancel(params)
    case 'outbox/retry':
      return demoOutboxRetry(params)
    case 'outbox/delete':
      return demoOutboxDelete(params)
    case 'contacts/list':
      return demoContactsList()
    case 'settings/get':
      return demoSettingsGet()
    case 'settings/set':
      return demoSettingsSet(params)
    case 'fs/dirs':
      return demoFsDirs(params)
    case 'fs/files':
      return demoFsFiles()
    case 'fs/readFile':
      return demoFsReadFile(params)
    case 'fs/saveUpload':
      return demoFsSaveUpload(params)
    case 'fs/defaultDir':
      return demoFsDefaultDir()
    case 'fs/saveAttachment':
      return demoFsSaveAttachment()

    default:
      return Promise.reject(new Error(`演示模式未实现：${method}`))
  }
}
