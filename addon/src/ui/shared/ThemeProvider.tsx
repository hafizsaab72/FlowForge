import "@spectrum-web-components/theme/express/scale-medium.js";
import "@spectrum-web-components/theme/express/theme-dark.js";
import "@spectrum-web-components/theme/express/theme-light.js";

import { AppEvent } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import { Theme } from "@swc-react/theme";
import React, { useEffect, useState } from "react";
import { useAddOn } from "../lib/sdk";

export type ColorScheme = "light" | "dark";

/** Maps the Express UI theme ("light" | "dark" | "lightest" | "darkest") to a Spectrum colour. */
export function toColorScheme(theme: string | undefined): ColorScheme {
    return theme === "dark" || theme === "darkest" ? "dark" : "light";
}

/**
 * Spectrum <sp-theme> whose colour follows Adobe Express live:
 * reads `app.ui.theme` on mount and listens for the "themechange" event.
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
    const { sdk } = useAddOn();
    const [color, setColor] = useState<ColorScheme>(() => toColorScheme(sdk.app.ui.theme));

    useEffect(() => {
        const onThemeChange = (data: { theme: string }) => setColor(toColorScheme(data.theme));
        sdk.app.on(AppEvent.themechange, onThemeChange);
        return () => sdk.app.off(AppEvent.themechange, onThemeChange);
    }, [sdk]);

    useEffect(() => {
        document.documentElement.style.colorScheme = color;
        document.documentElement.dataset.theme = color;
    }, [color]);

    return (
        <Theme system="express" scale="medium" color={color} className="app-theme">
            {children}
        </Theme>
    );
}
