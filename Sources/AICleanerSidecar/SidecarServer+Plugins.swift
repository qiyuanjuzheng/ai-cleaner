import AICleanerCore
import AICleanerMulticaClient
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func pluginsListPayload() -> RPCValue {
        .object([
            "plugins": .array(pluginSnapshots.map(RPCWire.plugin)),
            "builtInClients": .array(builtInClientStates.map { state in
                RPCWire.builtInClientPack(
                    profile: state.profile,
                    enabled: state.enabled,
                    hasUninstall: state.hasUninstall,
                    homeDirectory: platform.homeDirectory
                )
            })
        ])
    }

    static func builtInSessionActivityGuards(platform: any PlatformAdapter) -> [String: any SessionActivityGuard] {
        [MulticaSessionActivityGuard.clientID: MulticaSessionActivityGuard(platform: platform)]
    }

    func reloadPluginCatalogAsync() async {
        let safetyGuard = scanner.safetyGuard
        let targetPlatform = self.platform
        let settingsStore = self.settings
        let loader = self.pluginLoader
        let (disabledBuiltInIDs, builtInProfiles, builtInInstallSpecs, catalog) = await Task.detached(priority: .userInitiated) {
            let disabledBuiltInIDs = Set((try? settingsStore.load().disabledBuiltInClientIds) ?? [])
            let builtInProfiles = BuiltInClientRules.profiles(for: targetPlatform, safetyGuard: safetyGuard)
            let builtInInstallSpecs = InstallRuleCatalog.specs(for: targetPlatform)
            let catalog = loader.loadAndMerge(
                builtInProfiles: builtInProfiles,
                builtInInstallSpecs: builtInInstallSpecs
            )
            return (disabledBuiltInIDs, builtInProfiles, builtInInstallSpecs, catalog)
        }.value
        applyReloadedPluginCatalog(
            safetyGuard: safetyGuard,
            disabledBuiltInIDs: disabledBuiltInIDs,
            builtInProfiles: builtInProfiles,
            builtInInstallSpecs: builtInInstallSpecs,
            catalog: catalog
        )
    }

    func reloadPluginCatalog() {
        let safetyGuard = scanner.safetyGuard
        let disabledBuiltInIDs = Set((try? settings.load().disabledBuiltInClientIds) ?? [])
        let builtInProfiles = BuiltInClientRules.profiles(for: platform, safetyGuard: safetyGuard)
        let builtInInstallSpecs = InstallRuleCatalog.specs(for: platform)
        let catalog = pluginLoader.loadAndMerge(
            builtInProfiles: builtInProfiles,
            builtInInstallSpecs: builtInInstallSpecs
        )
        applyReloadedPluginCatalog(
            safetyGuard: safetyGuard,
            disabledBuiltInIDs: disabledBuiltInIDs,
            builtInProfiles: builtInProfiles,
            builtInInstallSpecs: builtInInstallSpecs,
            catalog: catalog
        )
    }

    func applyReloadedPluginCatalog(
        safetyGuard: SafetyGuard,
        disabledBuiltInIDs: Set<String>,
        builtInProfiles: [AIClientProfile],
        builtInInstallSpecs: [String: ClientInstallSpec],
        catalog: LoadedPluginCatalog
    ) {
        let activeScanProfiles = catalog.mergedProfiles.filter { !disabledBuiltInIDs.contains($0.id) }
        pluginSnapshots = catalog.snapshots
        builtInClientStates = builtInProfiles.map { profile in
            BuiltInClientState(
                profile: profile,
                enabled: !disabledBuiltInIDs.contains(profile.id),
                hasUninstall: builtInInstallSpecs[profile.id] != nil
            )
        }
        if usingDefaultScanner {
            scanner = ScanEngine(
                homeDirectory: platform.homeDirectory,
                builtInProfiles: activeScanProfiles,
                safetyGuard: safetyGuard,
                sessionActivityGuards: Self.builtInSessionActivityGuards(platform: platform),
                platform: platform
            )
        }
        if usingDefaultUninstallPlanner {
            uninstallPlanner = UninstallPlanner(
                platform: platform,
                safetyGuard: safetyGuard,
                profiles: catalog.mergedProfiles,
                specs: catalog.mergedInstallSpecs,
                projectProtection: projectProtection
            )
        }
        uninstallPreview = nil
        inventoryPreview = nil
        clearInventoryState()
    }

    func setPluginEnabled(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["id", "enabled"] else { throw RPCError.invalidParams }
        let id = try requiredString("id", in: params)
        guard let enabled = params["enabled"]?.bool else { throw RPCError.invalidParams }
        guard ClientPackValidation.isValidPluginID(id) else {
            throw RPCError.invalidParams
        }
        if pluginSnapshots.contains(where: { $0.id == id }) {
            let store = pluginStore
            do {
                _ = try await Task.detached(priority: .userInitiated) {
                    try store.setEnabled(pluginID: id, enabled: enabled)
                }.value
            } catch let error as RPCError {
                throw error
            } catch {
                throw RPCError.storage(error)
            }
            await reloadPluginCatalogAsync()
            guard let updated = pluginSnapshots.first(where: { $0.id == id }) else {
                throw RPCError.invalidParams
            }
            return .object(["plugin": RPCWire.plugin(updated)])
        }
        if builtInClientStates.contains(where: { $0.profile.id == id }) {
            let settingsStore = self.settings
            do {
                _ = try await Task.detached(priority: .userInitiated) {
                    try settingsStore.setBuiltInClientEnabled(clientID: id, enabled: enabled)
                }.value
            } catch let error as RPCError {
                throw error
            } catch {
                throw RPCError.storage(error)
            }
            await reloadPluginCatalogAsync()
            guard let updated = builtInClientStates.first(where: { $0.profile.id == id }) else {
                throw RPCError.invalidParams
            }
            return .object([
                "builtInClient": RPCWire.builtInClientPack(
                    profile: updated.profile,
                    enabled: updated.enabled,
                    hasUninstall: updated.hasUninstall,
                    homeDirectory: platform.homeDirectory
                )
            ])
        }
        throw RPCError.invalidParams
    }
}
