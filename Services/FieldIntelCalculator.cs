using WaZWeather.Models;

namespace WaZWeather.Services;

public static class FieldIntelCalculator
{
    private static readonly (string Code, string Name, double Lat, double Lon)[] NexradSites =
    [
        ("GRB", "Green Bay", 44.4986, -88.1111),
        ("ARX", "La Crosse", 43.8228, -91.1911),
        ("MKX", "Milwaukee", 42.9678, -88.5506),
        ("MPX", "Twin Cities", 44.8489, -93.5653),
        ("DLH", "Duluth", 46.8369, -92.2097),
        ("MQT", "Marquette", 46.5311, -87.5483),
        ("DVN", "Quad Cities", 41.6117, -90.5808),
        ("LOT", "Chicago", 41.6044, -88.0847),
    ];

    public static double DistanceMiles(double lat1, double lon1, double lat2, double lon2)
    {
        const double R = 3958.8;
        double dLat = (lat2 - lat1) * Math.PI / 180.0;
        double dLon = (lon2 - lon1) * Math.PI / 180.0;
        double a = Math.Sin(dLat / 2) * Math.Sin(dLat / 2)
                 + Math.Cos(lat1 * Math.PI / 180.0) * Math.Cos(lat2 * Math.PI / 180.0)
                 * Math.Sin(dLon / 2) * Math.Sin(dLon / 2);
        return R * 2.0 * Math.Atan2(Math.Sqrt(a), Math.Sqrt(1.0 - a));
    }

    public static (string Code, string Name) GetNearestNexrad(double lat, double lon)
    {
        var best = NexradSites[0];
        double bestDist = double.MaxValue;
        foreach (var s in NexradSites)
        {
            double d = Math.Pow(lat - s.Lat, 2) + Math.Pow(lon - s.Lon, 2);
            if (d < bestDist) { bestDist = d; best = s; }
        }
        return (best.Code, best.Name);
    }

    public static string FormatTemp(double tempF, string units)
    {
        if (units == "C") return $"{Math.Round((tempF - 32.0) * 5.0 / 9.0)}°";
        return $"{Math.Round(tempF)}°";
    }

    public static string FormatTempWithUnit(double tempF, string units)
    {
        if (units == "C") return $"{Math.Round((tempF - 32.0) * 5.0 / 9.0)}°C";
        return $"{Math.Round(tempF)}°F";
    }

    public static string FormatTempDelta(double deltaF, string units, string format = "0.1")
    {
        double val = units == "C" ? deltaF * 5.0 / 9.0 : deltaF;
        return $"{val.ToString(format)}°{(units == "C" ? "C" : "F")}";
    }

    public static string CompassDir(double deg)
    {
        string[] dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
        int idx = (int)Math.Round(((deg % 360) + 360) % 360 / 22.5) % 16;
        return dirs[idx];
    }

    public static (string Icon, string Label) DescribeWmo(int code, bool isNight = false) => code switch
    {
        0 => (isNight ? "🌙" : "☀️", "Clear"),
        1 => (isNight ? "🌙" : "🌤️", "Mostly Clear"),
        2 => (isNight ? "☁️" : "⛅", "Partly Cloudy"),
        3 => ("☁️", "Overcast"),
        45 or 48 => ("🌫️", "Fog"),
        51 or 53 or 55 => ("🌦️", "Drizzle"),
        56 or 57 => ("🧊", "Freezing Drizzle"),
        61 or 63 => ("🌧️", "Rain"),
        65 => ("⛈️", "Heavy Rain"),
        66 or 67 => ("🧊", "Freezing Rain"),
        71 or 73 => ("❄️", "Snow"),
        75 or 77 => ("🌨️", "Heavy Snow"),
        80 or 81 or 82 => ("🌦️", "Showers"),
        85 or 86 => ("🌨️", "Snow Showers"),
        95 => ("⛈️", "Thunderstorm"),
        96 or 99 => ("⛈️", "Severe T-Storm"),
        _ => (isNight ? "🌙" : "🌤️", "Fair")
    };

    public static List<TradeVerdict> ComputeTradeWindows(WeatherBundleResponse? bundle, string tempUnits = "F")
    {
        var list = new List<TradeVerdict>();
        var cur = bundle?.Weather?.Current;
        var hr = bundle?.Weather?.Hourly;
        if (cur is null || hr is null || hr.Temperature2m.Count == 0) return list;

        int nowIdx = FindCurrentHourIndex(hr.Time, cur.Time);
        int next48 = Math.Min(hr.Temperature2m.Count, nowIdx + 48);
        int next6 = Math.Min(hr.Precipitation.Count, nowIdx + 6);

        double min48Temp = double.MaxValue;
        for (int i = nowIdx; i < next48; i++) min48Temp = Math.Min(min48Temp, hr.Temperature2m[i]);

        double rainNext6h = 0;
        for (int i = nowIdx; i < next6; i++) rainNext6h += hr.Precipitation[i];

        // 1. Concrete Pour Window
        if (rainNext6h >= 0.08)
        {
            list.Add(new("Concrete Pour Window", "🧱", "NO-GO", "badge-red",
                $"Measurable precip ({rainNext6h:0.00}\" in next 6h) risks surface washout before initial set."));
        }
        else if (min48Temp < 32)
        {
            list.Add(new("Concrete Pour Window", "🧱", "BLANKETS REQ", "badge-amber",
                $"48h low hits {FormatTempWithUnit(min48Temp, tempUnits)}. Cold-weather blankets/accelerators required to protect cure."));
        }
        else if (cur.WindGusts10m >= 22 && cur.RelativeHumidity2m < 45)
        {
            list.Add(new("Concrete Pour Window", "🧱", "CAUTION", "badge-amber",
                $"Gusts {Math.Round(cur.WindGusts10m)} mph + {Math.Round(cur.RelativeHumidity2m)}% RH elevate plastic-shrinkage cracking risk."));
        }
        else
        {
            list.Add(new("Concrete Pour Window", "🧱", "GO", "badge-green",
                $"Dry 6h window and 48h low stays at {FormatTempWithUnit(min48Temp, tempUnits)}. Clean pour conditions."));
        }

        // 2. Exterior Paint / Stain / Caulk
        double dewSpread = cur.Temperature2m - cur.DewPoint2m;
        if (cur.Temperature2m < 45 || dewSpread < 5.0 || cur.RelativeHumidity2m >= 85 || rainNext6h >= 0.04)
        {
            var reason = cur.Temperature2m < 45
                ? $"Temp {FormatTempWithUnit(cur.Temperature2m, tempUnits)} is below {FormatTempWithUnit(45, tempUnits)} film-cure floor."
                : dewSpread < 5.0
                    ? $"Temp–DewPoint spread is only {FormatTempDelta(dewSpread, tempUnits)} (needs ≥ {FormatTempDelta(5, tempUnits, "0")} to avoid blushing/condensation)."
                    : $"High humidity ({Math.Round(cur.RelativeHumidity2m)}%) or incoming rain ({rainNext6h:0.00}\").";
            list.Add(new("Exterior Paint & Stain", "🎨", "NO-GO", "badge-red", reason));
        }
        else if (cur.Temperature2m < 50 || cur.WindGusts10m >= 18)
        {
            list.Add(new("Exterior Paint & Stain", "🎨", "MARGINAL", "badge-amber",
                $"Dew spread OK ({FormatTempDelta(dewSpread, tempUnits)}), but {FormatTempWithUnit(cur.Temperature2m, tempUnits)} / {Math.Round(cur.WindGusts10m)} mph gusts limit spraying."));
        }
        else
        {
            list.Add(new("Exterior Paint & Stain", "🎨", "GREEN LIGHT", "badge-green",
                $"Dew spread +{FormatTempDelta(dewSpread, tempUnits)}, RH {Math.Round(cur.RelativeHumidity2m)}%, dry next 6h. Ideal coating window."));
        }

        // 3. Roofing / Shingle / Crane Wind
        if (cur.WindGusts10m >= 28)
        {
            list.Add(new("Roofing & Crane Wind", "🏠", "HIGH WIND", "badge-red",
                $"Gusts hitting {Math.Round(cur.WindGusts10m)} mph ({CompassDir(cur.WindDirection10m)}). Unsafe for sheet goods, trusses, or lifts."));
        }
        else if (cur.WindGusts10m >= 18 || cur.Temperature2m < 40)
        {
            string note = cur.Temperature2m < 40
                ? $"Shingles below {FormatTempWithUnit(40, tempUnits)} won't self-seal (hand-tab required). Gusts {Math.Round(cur.WindGusts10m)} mph."
                : $"Gusts {Math.Round(cur.WindGusts10m)} mph ({CompassDir(cur.WindDirection10m)}). Watch tear-off debris & ridge lifts.";
            list.Add(new("Roofing & Crane Wind", "🏠", "CAUTION", "badge-amber", note));
        }
        else
        {
            list.Add(new("Roofing & Crane Wind", "🏠", "CLEAR", "badge-green",
                $"Calm gusts ({Math.Round(cur.WindGusts10m)} mph) and {FormatTempWithUnit(cur.Temperature2m, tempUnits)} deck temps."));
        }

        // 4. Winter Road / Black-Ice & Snow-to-Liquid Ratio (SLR)
        double max24 = cur.Temperature2m, min24 = cur.Temperature2m, snow24 = 0, precip24 = 0;
        int next24 = Math.Min(hr.Temperature2m.Count, nowIdx + 24);
        for (int i = nowIdx; i < next24; i++)
        {
            max24 = Math.Max(max24, hr.Temperature2m[i]);
            min24 = Math.Min(min24, hr.Temperature2m[i]);
            snow24 += i < hr.Snowfall.Count ? hr.Snowfall[i] : 0;
            precip24 += i < hr.Precipitation.Count ? hr.Precipitation[i] : 0;
        }

        if (snow24 >= 0.3)
        {
            string slr = cur.Temperature2m >= 30 ? "Heavy Wet Snow (~8:1 SLR)" : cur.Temperature2m >= 18 ? "Standard Snow (~12:1 SLR)" : "Light Blower Powder (~18:1 SLR)";
            string driftAxis = (cur.WindDirection10m >= 45 && cur.WindDirection10m <= 135) || (cur.WindDirection10m >= 225 && cur.WindDirection10m <= 315)
                ? "Drifting on N–S roads (Hwy 13 / I-39)"
                : "Drifting on E–W roads (Hwy 54 / Hwy 73)";
            list.Add(new("Snow & Rural Drift Intel", "❄️", $"{snow24:0.1}\" / 24h", "badge-sky", $"{slr}. {driftAxis}."));
        }
        else if (max24 >= 34 && min24 <= 31 && (precip24 > 0.02 || cur.RelativeHumidity2m >= 82))
        {
            list.Add(new("Black-Ice Refreeze Alert", "🧊", "REFREEZE", "badge-sky",
                $"Melt/freeze swing ({FormatTemp(max24, tempUnits)} → {FormatTempWithUnit(min24, tempUnits)}). Watch bridges, Hwy 54 overpasses & shaded driveways after dark."));
        }
        else
        {
            list.Add(new("Road Surface & Visibility", "🛣️", "NORMAL", "badge-green",
                $"No black-ice refreeze or accumulating snow flagged in the next 24 hours."));
        }

        return list;
    }

    public static LakeIntelVerdict ComputeLakeIntel(WeatherBundleResponse? bundle)
    {
        var cur = bundle?.Weather?.Current;
        var hr = bundle?.Weather?.Hourly;
        var usgs = bundle?.Usgs;
        var fdd = bundle?.Fdd;

        int cfs = usgs?.CurrentCfs ?? 0;
        string riverStatus = cfs == 0 ? "OFFLINE" : cfs >= 12000 ? "FLOOD WATCH" : cfs >= 8000 ? "HIGH FLOW" : cfs >= 5000 ? "ELEVATED" : "NORMAL FLOW";
        string riverBadge = cfs >= 12000 ? "badge-red" : cfs >= 8000 ? "badge-amber" : "badge-green";

        // Lake Wazeecha East-West Fetch Alignment (cos of angle from E-W axis)
        double windMph = cur?.WindSpeed10m ?? 0;
        double windDir = cur?.WindDirection10m ?? 270;
        double ewAlign = Math.Abs(Math.Sin(windDir * Math.PI / 180.0)); // 1.0 = pure E/W, 0.0 = pure N/S
        double chopFt = Math.Round(Math.Min(3.5, (windMph * 0.055) * (0.55 + 0.65 * ewAlign)), 1);
        string chopNote = ewAlign > 0.7
            ? $"{CompassDir(windDir)} wind aligns with Lake Wazeecha's E–W fetch"
            : $"{CompassDir(windDir)} cross-wind buffered by shoreline trees";

        // 3-hour Barometric Pressure Delta for Fishing Bite Score
        double pDelta3h = 0;
        if (cur is not null && hr is not null && hr.PressureMsl.Count > 3)
        {
            int idx = FindCurrentHourIndex(hr.Time, cur.Time);
            int prev = Math.Max(0, idx - 3);
            pDelta3h = Math.Round(cur.PressureMsl - hr.PressureMsl[prev], 1);
        }

        double bite = 5.5;
        if (pDelta3h <= -2.0) bite += 2.5;
        else if (pDelta3h <= -0.8) bite += 1.5;
        else if (pDelta3h >= 2.0) bite -= 1.2;
        if ((cur?.CloudCover ?? 0) is >= 35 and <= 85) bite += 0.8;
        if (windMph is >= 4 and <= 15) bite += 0.7;
        else if (windMph > 22) bite -= 1.2;
        bite = Math.Round(Math.Clamp(bite, 1.0, 9.8), 1);

        string biteNote = pDelta3h <= -1.0
            ? $"Falling barometer ({pDelta3h:+0.0;-0.0} hPa/3h) — pre-frontal feed window"
            : pDelta3h >= 1.5
                ? $"Rising barometer (+{pDelta3h:0.0} hPa/3h) — post-front sluggish bite"
                : $"Steady pressure ({pDelta3h:+0.0;-0.0} hPa/3h) — dawn/dusk best";

        double cumFdd = fdd?.CumulativeFdd ?? 0;
        string iceStatus = cumFdd <= 15
            ? "Open water / thin skim — NOT safe for foot traffic."
            : cumFdd < 120
                ? $"Early ice-making ({cumFdd:0} FDD) — variable thickness; spud every step."
                : $"Active winter ice pack ({cumFdd:0} FDD) — watch spillway & Fourmile Creek current.";

        return new LakeIntelVerdict(riverStatus, riverBadge, chopFt, chopNote, bite, biteNote, pDelta3h, iceStatus);
    }

    public static int FindCurrentHourIndex(List<string> times, string currentTime)
    {
        if (times.Count == 0 || string.IsNullOrEmpty(currentTime)) return 0;
        string prefix = currentTime.Length >= 13 ? currentTime[..13] : currentTime;
        for (int i = 0; i < times.Count; i++)
        {
            if (times[i].StartsWith(prefix, StringComparison.Ordinal)) return i;
        }
        return 0;
    }

    public static DisplayConditions ResolveDisplayConditions(WeatherBundleResponse? bundle)
    {
        var cur = bundle?.Weather?.Current;
        var st = bundle?.LiveStation;
        if (cur is null && (st is null || !st.TempF.HasValue))
        {
            return new DisplayConditions(false, 0, 0, 0, 0, 0, 0, "🌤️", "Loading…", false, null, null);
        }

        var wmo = cur is not null ? DescribeWmo(cur.WeatherCode) : ("🌤️", "Live");
        double tempF = cur?.Temperature2m ?? st?.TempF ?? 0;
        double feelsF = cur?.ApparentTemperature ?? st?.FeelsLikeF ?? tempF;
        double dewF = cur?.DewPoint2m ?? st?.DewPointF ?? tempF;
        double windMph = cur?.WindSpeed10m ?? st?.WindSpeedMph ?? 0;
        double gustMph = cur?.WindGusts10m ?? st?.WindGustMph ?? windMph;
        double windDir = cur?.WindDirection10m ?? st?.WindDirDeg ?? 0;
        string label = wmo.Item2;
        bool isPhysical = false;
        string? badge = null;
        double? correction = null;

        if (st is { IsFreshAndLocal: true, TempF: double realTemp })
        {
            isPhysical = true;
            if (cur is not null)
            {
                double diff = Math.Round(realTemp - cur.Temperature2m, 1);
                if (Math.Abs(diff) >= 1.5) correction = diff;
            }
            tempF = realTemp;
            if (st.FeelsLikeF.HasValue) feelsF = st.FeelsLikeF.Value;
            if (st.DewPointF.HasValue) dewF = st.DewPointF.Value;
            if (st.WindSpeedMph.HasValue) windMph = st.WindSpeedMph.Value;
            if (st.WindGustMph is double rg && rg > 0) gustMph = rg;
            else if (gustMph < windMph) gustMph = windMph;
            if (st.WindDirDeg.HasValue) windDir = st.WindDirDeg.Value;
            if (!string.IsNullOrWhiteSpace(st.TextDescription)) label = st.TextDescription;

            badge = $"Live sensor · {st.StationId} ({st.DistanceMiles:0.0} mi)";
        }

        return new DisplayConditions(
            true,
            tempF,
            feelsF,
            dewF,
            windMph,
            gustMph,
            windDir,
            wmo.Item1,
            label,
            isPhysical,
            badge,
            correction
        );
    }

    public static List<ModelConsensusDay> ComputeModelConsensus(WeatherBundleResponse? bundle, string tempUnits = "F")
    {
        var list = new List<ModelConsensusDay>();
        var ens = bundle?.Ensemble;
        int count = ens?.Time.Count ?? 0;
        if (ens is null || count == 0) return list;

        static double At(List<double> a, int i) => i < a.Count ? a[i] : 0;

        for (int i = 0; i < count; i++)
        {
            double gfsT = At(ens.GfsMax, i), eurT = At(ens.EcmwfMax, i), gemT = At(ens.GemMax, i), icoT = At(ens.IconMax, i);
            double gfsP = At(ens.GfsPrecip, i), eurP = At(ens.EcmwfPrecip, i), gemP = At(ens.GemPrecip, i), icoP = At(ens.IconPrecip, i);
            double gfsS = At(ens.GfsSnow, i), eurS = At(ens.EcmwfSnow, i), gemS = At(ens.GemSnow, i), icoS = At(ens.IconSnow, i);

            double maxT = Math.Max(Math.Max(gfsT, eurT), Math.Max(gemT, icoT));
            double minT = Math.Min(Math.Min(gfsT, eurT), Math.Min(gemT, icoT));
            double spreadT = maxT - minT;

            double maxP = Math.Max(Math.Max(gfsP, eurP), Math.Max(gemP, icoP));
            double minP = Math.Min(Math.Min(gfsP, eurP), Math.Min(gemP, icoP));
            double spreadP = maxP - minP;

            double maxS = Math.Max(Math.Max(gfsS, eurS), Math.Max(gemS, icoS));
            double minS = Math.Min(Math.Min(gfsS, eurS), Math.Min(gemS, icoS));
            double spreadS = maxS - minS;

            int wetModels = 0;
            if (gfsS >= 0.1 || gfsP >= 0.01) wetModels++;
            if (eurS >= 0.1 || eurP >= 0.01) wetModels++;
            if (gemS >= 0.1 || gemP >= 0.01) wetModels++;
            if (icoS >= 0.1 || icoP >= 0.01) wetModels++;

            int conf = (int)Math.Clamp(Math.Round(98.0 - 3.2 * spreadT - 28.0 * spreadP - 9.0 * spreadS - (wetModels is > 0 and < 4 ? 6.0 : 0.0)), 25, 98);

            string shortBadge;
            string badgeClass;
            if (conf >= 82)
            {
                shortBadge = $"{conf}% Sure";
                badgeClass = "badge-green";
            }
            else if (conf >= 64)
            {
                shortBadge = $"{conf}% Watch";
                badgeClass = "badge-amber";
            }
            else
            {
                shortBadge = $"{conf}% Split";
                badgeClass = "badge-red";
            }

            string halfSpreadStr = FormatTempDelta(Math.Max(1.0, Math.Round(spreadT / 2.0)), tempUnits, "0");
            string explanation;
            if (spreadS >= 1.5)
            {
                explanation = $"Models disagree on snow: range {minS:0.1}\" to {maxS:0.1}\" across US, Euro, Canadian & German runs.";
            }
            else if (spreadP >= 0.35)
            {
                explanation = $"Rain totals vary across models ({minP:0.00}\" to {maxP:0.00}\") — timing or track could shift.";
            }
            else if (spreadT >= 7.0)
            {
                explanation = $"High temp spread of {FormatTempDelta(Math.Round(spreadT), tempUnits, "0")} ({FormatTemp(minT, tempUnits)}–{FormatTempWithUnit(maxT, tempUnits)}) depending on front timing.";
            }
            else if (wetModels is > 0 and < 4)
            {
                string kind = maxS >= 0.1 ? "light snow" : "light precip";
                explanation = $"Mixed precip signal: {wetModels} of 4 models show {kind} while others stay dry; highs within ±{halfSpreadStr}.";
            }
            else
            {
                explanation = $"Strong 4-model agreement: highs within ±{halfSpreadStr} and consistent precip.";
            }

            list.Add(new ModelConsensusDay(
                conf,
                shortBadge,
                badgeClass,
                explanation,
                gfsT, eurT, gemT, icoT,
                gfsP, eurP, gemP, icoP,
                gfsS, eurS, gemS, icoS
            ));
        }

        return list;
    }

    public static List<ActivityWindowResult> ComputeActivityWindows(WeatherBundleResponse? bundle, string tempUnits = "F")
    {
        var results = new List<ActivityWindowResult>();
        var cur = bundle?.Weather?.Current;
        var hr = bundle?.Weather?.Hourly;
        if (cur is null || hr is null || hr.Time.Count < 12) return results;

        int startIdx = FindCurrentHourIndex(hr.Time, cur.Time);
        int endIdx = Math.Min(hr.Time.Count - 4, startIdx + 48);
        if (endIdx <= startIdx) return results;

        static string FormatSpan(string startIso, int hours)
        {
            if (!DateTime.TryParse(startIso, out var dt)) return startIso;
            var end = dt.AddHours(hours);
            string dayPrefix = dt.Date == DateTime.Now.Date ? "Today"
                : dt.Date == DateTime.Now.Date.AddDays(1) ? "Tomorrow"
                : dt.ToString("ddd");
            return $"{dayPrefix} {dt:h tt}–{end:h tt}";
        }

        // 1. Outdoor Project / Yard & Jobsite (4h daylight block: 7 AM - 6 PM)
        double bestOutScore = -999;
        int bestOutIdx = startIdx;
        for (int i = startIdx; i <= endIdx; i++)
        {
            if (!DateTime.TryParse(hr.Time[i], out var dt) || dt.Hour < 7 || dt.Hour > 15) continue;
            double avgT = 0, maxP = 0, maxG = 0, sumPrecip = 0;
            for (int k = 0; k < 4; k++)
            {
                int idx = i + k;
                avgT += idx < hr.Temperature2m.Count ? hr.Temperature2m[idx] : 40;
                maxP = Math.Max(maxP, idx < hr.PrecipitationProbability.Count ? hr.PrecipitationProbability[idx] : 0);
                maxG = Math.Max(maxG, idx < hr.WindGusts10m.Count ? hr.WindGusts10m[idx] : 0);
                sumPrecip += idx < hr.Precipitation.Count ? hr.Precipitation[idx] : 0;
            }
            avgT /= 4.0;
            double tempPenalty = avgT < 58 ? (58 - avgT) * 0.9 : (avgT - 76) * 1.1;
            double score = 100.0 - Math.Max(0, tempPenalty) - maxP * 0.7 - sumPrecip * 180.0 - Math.Max(0, maxG - 12) * 1.6;
            if (score > bestOutScore) { bestOutScore = score; bestOutIdx = i; }
        }
        {
            double t = hr.Temperature2m[bestOutIdx];
            double g = bestOutIdx < hr.WindGusts10m.Count ? hr.WindGusts10m[bestOutIdx] : 0;
            double p = bestOutIdx < hr.PrecipitationProbability.Count ? hr.PrecipitationProbability[bestOutIdx] : 0;
            string badge = bestOutScore >= 68 ? "GREAT" : bestOutScore >= 42 ? "FAIR" : "CHILLY";
            string cls = bestOutScore >= 68 ? "badge-green" : bestOutScore >= 42 ? "badge-sky" : "badge-amber";
            results.Add(new ActivityWindowResult(
                "outdoor", "🔨", "Outdoor Project", FormatSpan(hr.Time[bestOutIdx], 4), badge, cls,
                $"~{FormatTempWithUnit(t, tempUnits)}, {Math.Round(p)}% precip chance, gusts ~{Math.Round(g)} mph."));
        }

        // 2. Lake & Fishing Window (4h daylight block: low E-W chop + dry)
        double bestLakeScore = -999;
        int bestLakeIdx = startIdx;
        for (int i = startIdx; i <= endIdx; i++)
        {
            if (!DateTime.TryParse(hr.Time[i], out var dt) || dt.Hour < 6 || dt.Hour > 16) continue;
            double avgWind = 0, maxProb = 0, avgT = 0;
            for (int k = 0; k < 4; k++)
            {
                int idx = i + k;
                avgWind += idx < hr.WindSpeed10m.Count ? hr.WindSpeed10m[idx] : 10;
                maxProb = Math.Max(maxProb, idx < hr.PrecipitationProbability.Count ? hr.PrecipitationProbability[idx] : 0);
                avgT += idx < hr.Temperature2m.Count ? hr.Temperature2m[idx] : 35;
            }
            avgWind /= 4.0;
            avgT /= 4.0;
            double score = 100.0 - Math.Abs(avgWind - 7.0) * 3.0 - maxProb * 0.6 - Math.Max(0, 45 - avgT) * 0.7;
            if (score > bestLakeScore) { bestLakeScore = score; bestLakeIdx = i; }
        }
        {
            double w = bestLakeIdx < hr.WindSpeed10m.Count ? hr.WindSpeed10m[bestLakeIdx] : 0;
            double t = hr.Temperature2m[bestLakeIdx];
            string badge = w <= 11 ? "CALM" : w <= 17 ? "BREEZY" : "CHOPPY";
            string cls = w <= 11 ? "badge-green" : w <= 17 ? "badge-amber" : "badge-red";
            results.Add(new ActivityWindowResult(
                "lake", "🎣", "Lake & Outdoors", FormatSpan(hr.Time[bestLakeIdx], 4), badge, cls,
                $"Winds ~{Math.Round(w)} mph at {FormatTempWithUnit(t, tempUnits)} — calmest water in next 48h."));
        }

        // 3. Road & Commute Outlook (Next 24h worst hazard check)
        int check24 = Math.Min(hr.Time.Count, startIdx + 24);
        double maxSnowHr = 0, totalSnow24 = 0, minRoadT = 999, maxRoadT = -999, totalPrecip24 = 0;
        int worstRoadIdx = -1;
        for (int i = startIdx; i < check24; i++)
        {
            double s = i < hr.Snowfall.Count ? hr.Snowfall[i] : 0;
            double pr = i < hr.Precipitation.Count ? hr.Precipitation[i] : 0;
            double t = hr.Temperature2m[i];
            totalSnow24 += s;
            totalPrecip24 += pr;
            minRoadT = Math.Min(minRoadT, t);
            maxRoadT = Math.Max(maxRoadT, t);
            if (s > maxSnowHr) { maxSnowHr = s; worstRoadIdx = i; }
        }
        if (totalSnow24 >= 0.3 && worstRoadIdx >= 0)
        {
            results.Add(new ActivityWindowResult(
                "drive", "🛣️", "24h Road Check", FormatSpan(hr.Time[worstRoadIdx], 3), "SLICK", "badge-amber",
                $"~{totalSnow24:0.1}\" snow over next 24h — heaviest around {FormatSpan(hr.Time[worstRoadIdx], 2)}."));
        }
        else if (maxRoadT >= 34 && minRoadT <= 30 && totalPrecip24 >= 0.03)
        {
            results.Add(new ActivityWindowResult(
                "drive", "🛣️", "24h Road Check", "Tonight / Early AM", "REFREEZE", "badge-amber",
                $"Wet pavement dropping from {FormatTemp(maxRoadT, tempUnits)} to {FormatTempWithUnit(minRoadT, tempUnits)} — watch bridges."));
        }
        else
        {
            results.Add(new ActivityWindowResult(
                "drive", "🛣️", "24h Road Check", "Next 24 Hours", "CLEAR", "badge-green",
                "Dry roads — no accumulating snow or freeze-thaw black ice flagged."));
        }

        return results;
    }
}
