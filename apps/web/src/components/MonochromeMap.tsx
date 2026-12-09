import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

interface MonochromeMapProps {
  lat: number;
  lng: number;
  accuracy: number;
}

/**
 * Clean monochrome vector-styled map rendered via Leaflet + Carto Positron tiles,
 * grayscale-filtered in CSS so zero fourth-color hues enter the 3-color palette.
 */
export function MonochromeMap({ lat, lng, accuracy }: MonochromeMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerRef = useRef<L.CircleMarker | null>(null);
  const accuracyRef = useRef<L.Circle | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || mapRef.current) return;

    const map = L.map(el, {
      center: [lat, lng],
      zoom: 15,
      zoomControl: false,
      attributionControl: true,
    });

    L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
      subdomains: 'abcd',
      maxZoom: 19,
      attribution: '&copy; OSM &copy; CARTO',
    }).addTo(map);

    accuracyRef.current = L.circle([lat, lng], {
      radius: Math.max(accuracy, 12),
      color: '#141517',
      weight: 1,
      fillColor: '#141517',
      fillOpacity: 0.09,
    }).addTo(map);

    markerRef.current = L.circleMarker([lat, lng], {
      radius: 7,
      color: '#141517',
      weight: 2,
      fillColor: '#FF3B1D',
      fillOpacity: 1,
    }).addTo(map);

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    markerRef.current?.setLatLng([lat, lng]);
    accuracyRef.current?.setLatLng([lat, lng]);
    accuracyRef.current?.setRadius(Math.max(accuracy, 12));
    map.flyTo([lat, lng], map.getZoom(), { duration: 0.65 });
  }, [accuracy, lat, lng]);

  return (
    <div className="fx-map-wrap">
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
    </div>
  );
}
