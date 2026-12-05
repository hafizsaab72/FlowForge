import React from "react";
import { ComposeScreen } from "../screens/ComposeScreen";
import { HistoryScreen } from "../screens/HistoryScreen";
import { PlanScreen } from "../screens/PlanScreen";
import { PreflightScreen } from "../screens/PreflightScreen";
import { RunScreen } from "../screens/RunScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { ThemeProvider } from "../shared";
import { FlowProvider, useFlow } from "../state";
import "../flowforge.css";

function Screens() {
    const { screen } = useFlow();
    switch (screen) {
        case "plan":
            return <PlanScreen />;
        case "preflight":
            return <PreflightScreen />;
        case "run":
            return <RunScreen />;
        case "settings":
            return <SettingsScreen />;
        case "history":
            return <HistoryScreen />;
        default:
            return <ComposeScreen />;
    }
}

/** Top-level screen switcher. */
const App = () => (
    <ThemeProvider>
        <FlowProvider>
            <Screens />
        </FlowProvider>
    </ThemeProvider>
);

export default App;
