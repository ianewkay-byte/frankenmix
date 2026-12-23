import SwiftUI

@main
struct FrankenMixApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
                .ignoresSafeArea(.all)
                .preferredColorScheme(.dark)
        }
    }
}
