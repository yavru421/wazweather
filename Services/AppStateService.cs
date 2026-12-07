using System.Net.Http.Json;
using Microsoft.JSInterop;
using WaZWeather.Models;

namespace WaZWeather.Services;

public sealed class AppStateService
{
    private readonly HttpClient _http;
    private readonly IJSRuntime _js;

    public const double DefaultLat = 44.3936;
    public const double DefaultLon = -89.8173;

    public double ActiveLat { get; private set; } = DefaultLat;
    public double ActiveLon { get; private set; } = DefaultLon;
    public string ActiveLabel { get; private set; } = "Lake Wazeecha";
    public string ActiveSubLabel { get; private set; } = "54494 · WI Rapids";
    public string TempUnits { get; private set; } = "F";
    public bool GpsAutoMode { get; private set; }
    public string ActiveRadarLayer { get; private set; } = "radar";

    public UserProfile? CurrentUser { get; private set; }
    public List<SavedLocation> SavedLocations { get; private set; } = new();
    public WeatherBundleResponse? Bundle { get; private set; }
    public RainVectorResult RainVector { get; private set; } = new();
    public bool IsLoadingBundle { get; private set; }
    public string? StatusMessage { get; private set; }

    public event Action? OnChange;

    public AppStateService(HttpClient http, IJSRuntime js)
    {
        _http = http;
        _js = js;
    }

    private void Notify() => OnChange?.Invoke();

    public async Task InitializeAsync()
    {
        bool hasSavedLocalLoc = false;
        // 1. Load local fallback prefs first for instant paint
        try
        {
            var savedUnits = await _js.InvokeAsync<string?>("localStorage.getItem", "waz_units");
            if (savedUnits is "F" or "C") TempUnits = savedUnits;

            var savedGps = await _js.InvokeAsync<string?>("localStorage.getItem", "waz_gps_auto");
            if (savedGps == "1") GpsAutoMode = true;

            var savedLocJson = await _js.InvokeAsync<string?>("localStorage.getItem", "waz_active_loc");
            if (!string.IsNullOrWhiteSpace(savedLocJson))
            {
                var loc = System.Text.Json.JsonSerializer.Deserialize<SavedLocation>(savedLocJson);
                if (loc is not null && loc.Lat != 0)
                {
                    hasSavedLocalLoc = true;
                    ActiveLat = loc.Lat;
                    ActiveLon = loc.Lon;
                    ActiveLabel = string.IsNullOrWhiteSpace(loc.Label) ? loc.CityName : loc.Label;
                    ActiveSubLabel = loc.CityName;
                }
            }
        }
        catch { /* ignore localStorage errors */ }

        // 2. Check authenticated D1 session cookie
        await RefreshAuthAsync();

        // 2b. Zero-Prompt Cloudflare Edge Auto-Location (request.cf) for first-time visitors
        if (!hasSavedLocalLoc && CurrentUser is null && !GpsAutoMode)
        {
            try
            {
                var cf = await _http.GetFromJsonAsync<CfLocationHint>("/api/cf");
                if (cf is { IsFallback: false } && Math.Abs(cf.Lat) > 0.01 && !string.IsNullOrWhiteSpace(cf.City))
                {
                    ActiveLat = cf.Lat;
                    ActiveLon = cf.Lon;
                    ActiveLabel = cf.City;
                    ActiveSubLabel = string.IsNullOrWhiteSpace(cf.Region) ? cf.Country : $"{cf.City}, {cf.Region}";
                    Notify();
                }
            }
            catch { /* keep Lake Wazeecha default */ }
        }

        // 3. Fetch live bundle for active location
        await LoadBundleAsync();
    }

    public async Task RefreshAuthAsync()
    {
        try
        {
            var me = await _http.GetFromJsonAsync<AuthMeResponse>("/api/auth/me");
            if (me is { Authenticated: true, User: not null })
            {
                CurrentUser = me.User;
                SavedLocations = me.Locations ?? new();
                TempUnits = me.User.TempUnits is "C" ? "C" : "F";
                GpsAutoMode = me.User.GpsAutoMode;
                ActiveRadarLayer = me.User.DefaultRadarLayer;

                var def = SavedLocations.FirstOrDefault(l => l.IsDefault == 1) ?? SavedLocations.FirstOrDefault();
                if (def is not null && !GpsAutoMode)
                {
                    ActiveLat = def.Lat;
                    ActiveLon = def.Lon;
                    ActiveLabel = def.Label;
                    ActiveSubLabel = def.CityName;
                }
            }
            else
            {
                CurrentUser = null;
                SavedLocations = new();
            }
        }
        catch { /* offline guest mode */ }
        Notify();
    }

    public async Task LoadBundleAsync()
    {
        IsLoadingBundle = true;
        Notify();
        try
        {
            Bundle = await _http.GetFromJsonAsync<WeatherBundleResponse>(
                $"/api/bundle?lat={ActiveLat:F4}&lon={ActiveLon:F4}");
        }
        catch (Exception ex)
        {
            StatusMessage = $"Feed refresh failed: {ex.Message}";
        }
        finally
        {
            IsLoadingBundle = false;
            Notify();
        }
    }

    public async Task SetLocationAsync(double lat, double lon, string label, string subLabel)
    {
        ActiveLat = lat;
        ActiveLon = lon;
        ActiveLabel = label;
        ActiveSubLabel = subLabel;

        try
        {
            var json = System.Text.Json.JsonSerializer.Serialize(new SavedLocation
            {
                Label = label,
                CityName = subLabel,
                Lat = lat,
                Lon = lon
            });
            await _js.InvokeVoidAsync("localStorage.setItem", "waz_active_loc", json);
        }
        catch { }

        Notify();
        await LoadBundleAsync();
    }

    public void UpdateRainVector(RainVectorResult vec)
    {
        RainVector = vec;
        Notify();
    }

    public async Task ToggleUnitsAsync()
    {
        TempUnits = TempUnits == "F" ? "C" : "F";
        try { await _js.InvokeVoidAsync("localStorage.setItem", "waz_units", TempUnits); } catch { }
        if (CurrentUser is not null)
        {
            await SavePreferencesAsync();
        }
        Notify();
    }

    public async Task SetGpsAutoModeAsync(bool enabled)
    {
        GpsAutoMode = enabled;
        try { await _js.InvokeVoidAsync("localStorage.setItem", "waz_gps_auto", enabled ? "1" : "0"); } catch { }
        if (CurrentUser is not null)
        {
            await SavePreferencesAsync();
        }
        Notify();
    }

    public async Task SavePreferencesAsync()
    {
        if (CurrentUser is null) return;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Patch, "/api/auth/preferences")
            {
                Content = JsonContent.Create(new
                {
                    gpsAutoMode = GpsAutoMode,
                    tempUnits = TempUnits,
                    defaultRadarLayer = ActiveRadarLayer
                })
            };
            using var resp = await _http.SendAsync(req);
            if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            {
                HandleUnauthorized();
            }
        }
        catch { }
    }

    private void HandleUnauthorized()
    {
        CurrentUser = null;
        SavedLocations = new();
        Notify();
    }

    private async Task ClearLocalPrefsAsync()
    {
        try
        {
            await _js.InvokeVoidAsync("localStorage.removeItem", "waz_units");
            await _js.InvokeVoidAsync("localStorage.removeItem", "waz_gps_auto");
            await _js.InvokeVoidAsync("localStorage.removeItem", "waz_active_loc");
        }
        catch { }
    }

    public async Task<(bool Ok, string? Error)> RegisterAsync(string email, string displayName, string password)
    {
        try
        {
            var prevUnits = TempUnits;
            var prevGps = GpsAutoMode;
            var prevLayer = ActiveRadarLayer;
            var prevLat = ActiveLat;
            var prevLon = ActiveLon;
            var prevLabel = ActiveLabel;
            var prevSub = ActiveSubLabel;

            using var resp = await _http.PostAsJsonAsync("/api/auth/register", new { email, displayName, password });
            AuthMeResponse? data = null;
            try { data = await resp.Content.ReadFromJsonAsync<AuthMeResponse>(); } catch { }
            if (!resp.IsSuccessStatusCode || data is not { Authenticated: true, User: not null })
            {
                return (false, data?.Error ?? $"Registration failed (HTTP {(int)resp.StatusCode}).");
            }

            CurrentUser = data.User;
            SavedLocations = data.Locations ?? new();

            // Migrate guest preferences & active location to newly created account
            if (prevUnits != "F" || prevGps || prevLayer != "radar")
            {
                TempUnits = prevUnits;
                GpsAutoMode = prevGps;
                ActiveRadarLayer = prevLayer;
                await SavePreferencesAsync();
            }
            if (Math.Abs(prevLat - DefaultLat) > 0.02 || Math.Abs(prevLon - DefaultLon) > 0.02)
            {
                await SaveLocationAsync(prevLabel, string.IsNullOrWhiteSpace(prevSub) ? prevLabel : prevSub, null, prevLat, prevLon, true);
            }

            Notify();
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, $"Network error: {ex.Message}");
        }
    }

    public async Task<(bool Ok, string? Error)> LoginAsync(string email, string password)
    {
        try
        {
            using var resp = await _http.PostAsJsonAsync("/api/auth/login", new { email, password });
            AuthMeResponse? data = null;
            try { data = await resp.Content.ReadFromJsonAsync<AuthMeResponse>(); } catch { }
            if (!resp.IsSuccessStatusCode || data is not { Authenticated: true, User: not null })
            {
                return (false, data?.Error ?? "Invalid email or password.");
            }

            CurrentUser = data.User;
            SavedLocations = data.Locations ?? new();
            TempUnits = data.User.TempUnits is "C" ? "C" : "F";
            GpsAutoMode = data.User.GpsAutoMode;
            ActiveRadarLayer = string.IsNullOrWhiteSpace(data.User.DefaultRadarLayer) ? "radar" : data.User.DefaultRadarLayer;

            try
            {
                await _js.InvokeVoidAsync("localStorage.setItem", "waz_units", TempUnits);
                await _js.InvokeVoidAsync("localStorage.setItem", "waz_gps_auto", GpsAutoMode ? "1" : "0");
            }
            catch { }

            var def = SavedLocations.FirstOrDefault(l => l.IsDefault == 1) ?? SavedLocations.FirstOrDefault();
            bool locChanged = false;
            if (def is not null && !GpsAutoMode)
            {
                if (Math.Abs(ActiveLat - def.Lat) > 0.005 || Math.Abs(ActiveLon - def.Lon) > 0.005)
                {
                    locChanged = true;
                }
                ActiveLat = def.Lat;
                ActiveLon = def.Lon;
                ActiveLabel = def.Label;
                ActiveSubLabel = def.CityName;
            }

            Notify();
            if (locChanged)
            {
                await LoadBundleAsync();
            }
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, $"Network error: {ex.Message}");
        }
    }

    public async Task LogoutAsync()
    {
        try { await _http.PostAsync("/api/auth/logout", null); } catch { }
        await ClearLocalPrefsAsync();
        CurrentUser = null;
        SavedLocations = new();
        Notify();
    }

    public async Task<(bool Ok, string? Error)> LogoutAllAsync()
    {
        try
        {
            using var resp = await _http.PostAsync("/api/auth/logout-all", null);
            ApiActionResponse? data = null;
            try { data = await resp.Content.ReadFromJsonAsync<ApiActionResponse>(); } catch { }
            if (!resp.IsSuccessStatusCode) return (false, data?.Error ?? "Failed to sign out all devices.");
            await ClearLocalPrefsAsync();
            CurrentUser = null;
            SavedLocations = new();
            Notify();
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    public async Task<List<UserSessionDto>> GetMySessionsAsync()
    {
        if (CurrentUser is null) return new();
        try
        {
            using var resp = await _http.GetAsync("/api/auth/sessions");
            if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            {
                HandleUnauthorized();
                return new();
            }
            if (!resp.IsSuccessStatusCode) return new();
            var data = await resp.Content.ReadFromJsonAsync<UserSessionsResponse>();
            return data?.Sessions ?? new();
        }
        catch
        {
            return new();
        }
    }

    public async Task<(bool Ok, string? Error)> ChangePasswordAsync(string currentPassword, string newPassword)
    {
        try
        {
            var resp = await _http.PostAsJsonAsync("/api/auth/password", new { currentPassword, newPassword });
            var data = await resp.Content.ReadFromJsonAsync<ApiActionResponse>();
            if (!resp.IsSuccessStatusCode || data is not { Ok: true })
            {
                return (false, data?.Error ?? "Password change failed.");
            }
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    public async Task<List<GeocodeResult>> SearchPlacesAsync(string query)
    {
        if (string.IsNullOrWhiteSpace(query) || query.Trim().Length < 2) return new();
        try
        {
            var resp = await _http.GetFromJsonAsync<GeocodeResponse>($"/api/geocode?q={Uri.EscapeDataString(query.Trim())}");
            return resp?.Results ?? new();
        }
        catch
        {
            return new();
        }
    }

    public async Task<(bool Ok, string? Error)> SaveLocationAsync(string label, string cityName, string? zipCode, double lat, double lon, bool isDefault)
    {
        if (CurrentUser is null) return (false, "Sign in to save locations.");
        if (SavedLocations.Any(l => Math.Abs(l.Lat - lat) < 0.012 && Math.Abs(l.Lon - lon) < 0.012))
        {
            return (false, "This spot is already in your Saved Spots.");
        }
        try
        {
            using var resp = await _http.PostAsJsonAsync("/api/locations", new { label, cityName, zipCode, lat, lon, isDefault });
            if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            {
                HandleUnauthorized();
                return (false, "Your session expired — please sign in again.");
            }
            LocationsResponse? data = null;
            try { data = await resp.Content.ReadFromJsonAsync<LocationsResponse>(); } catch { }
            if (!resp.IsSuccessStatusCode)
            {
                return (false, data?.Error ?? $"Could not save location (HTTP {(int)resp.StatusCode}).");
            }
            if (data?.Locations is not null) SavedLocations = data.Locations;
            Notify();
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, $"Network error: {ex.Message}");
        }
    }

    public async Task<(bool Ok, string? Error)> SetDefaultLocationAsync(string id)
    {
        if (CurrentUser is null) return (false, "Sign in to manage locations.");
        try
        {
            using var resp = await _http.PutAsync($"/api/locations/{id}/default", null);
            if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            {
                HandleUnauthorized();
                return (false, "Your session expired — please sign in again.");
            }
            if (!resp.IsSuccessStatusCode)
            {
                return (false, $"Could not set default spot (HTTP {(int)resp.StatusCode}).");
            }
            var data = await resp.Content.ReadFromJsonAsync<LocationsResponse>();
            if (data?.Locations is not null) SavedLocations = data.Locations;
            Notify();
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, $"Network error: {ex.Message}");
        }
    }

    public async Task<(bool Ok, string? Error)> DeleteLocationAsync(string id)
    {
        if (CurrentUser is null) return (false, "Sign in to manage locations.");
        try
        {
            using var resp = await _http.DeleteAsync($"/api/locations/{id}");
            if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            {
                HandleUnauthorized();
                return (false, "Your session expired — please sign in again.");
            }
            if (!resp.IsSuccessStatusCode)
            {
                return (false, $"Could not delete spot (HTTP {(int)resp.StatusCode}).");
            }
            var data = await resp.Content.ReadFromJsonAsync<LocationsResponse>();
            if (data?.Locations is not null) SavedLocations = data.Locations;
            Notify();
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, $"Network error: {ex.Message}");
        }
    }
}
