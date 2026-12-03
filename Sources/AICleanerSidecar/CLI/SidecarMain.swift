import AICleanerSidecarKit

@main
struct SidecarMain {
    static func main() async {
        await SidecarRuntime.run()
    }
}
