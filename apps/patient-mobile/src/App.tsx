import { Component, lazy, type ReactNode, Suspense, useState } from "react";
import { Platform, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { BootScreen, Frame, frameContent } from "./frame";
import { Button, Card, Muted, s } from "./ui";

const devBanner = Platform.OS === "web";

// Start loading the wallet/crypto/Effect runtime chunk immediately while the shell paints.
const loadWalletApp = () => import("./WalletApp");
void loadWalletApp().catch(() => undefined);

interface BoundaryProps {
  readonly onRetry: () => void;
  readonly children: ReactNode;
}

class WalletLoadBoundary extends Component<BoundaryProps, { readonly failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  private readonly retry = () => {
    this.props.onRetry();
    this.setState({ failed: false });
  };

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Frame devBanner={devBanner}>
        <View style={frameContent}>
          <Card>
            <Text style={s.title}>Could not load wallet</Text>
            <Muted>Check your connection and try again.</Muted>
            <Button kind="primary" label="Try again" onPress={this.retry} />
            {devBanner && <Button label="Reload page" onPress={() => window.location.reload()} />}
          </Card>
        </View>
      </Frame>
    );
  }
}

export default function App() {
  const [WalletApp, setWalletApp] = useState(() => lazy(loadWalletApp));
  return (
    <SafeAreaProvider>
      <WalletLoadBoundary onRetry={() => setWalletApp(() => lazy(loadWalletApp))}>
        <Suspense fallback={<BootScreen devBanner={devBanner} label="Checking wallet…" />}>
          <WalletApp />
        </Suspense>
      </WalletLoadBoundary>
    </SafeAreaProvider>
  );
}
