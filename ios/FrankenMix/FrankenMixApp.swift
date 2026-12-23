import SwiftUI

@main
struct FrankenMixApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
                .ignoresSafeArea(.container, edges: .top)
                .preferredColorScheme(.dark)
        }
    }
}
