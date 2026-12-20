const params = new URLSearchParams(window.location.search);
const activeTabId = params.get('tabId');
let currentZoom = parseFloat(params.get('zoom') || '1.0');

const zoomValue = document.getElementById('zoom-value') as HTMLSpanElement | null;
const zoomInBtn = document.getElementById('zoom-in') as HTMLButtonElement | null;
const zoomOutBtn = document.getElementById('zoom-out') as HTMLButtonElement | null;

function updateZoomDisplay() {
    if (zoomValue) zoomValue.textContent = `${Math.round(currentZoom * 100)}%`;
}

async function changeZoom(direction: 'in' | 'out') {
    if (!activeTabId) return;
    await window.zoomAPI[direction](activeTabId);
    currentZoom = await window.zoomAPI.get(activeTabId);
    updateZoomDisplay();
}

updateZoomDisplay();

if (zoomInBtn) zoomInBtn.onclick = () => changeZoom('in');
if (zoomOutBtn) zoomOutBtn.onclick = () => changeZoom('out');

document.querySelectorAll<HTMLDivElement>('.menu-item[data-page]').forEach(item => {
    item.onclick = async () => {
        const page = item.dataset.page as string;
        await window.electronAPI.createTab({ label: item.textContent || page, url: `flowtap://${page}` });
        window.close();
    };
});
