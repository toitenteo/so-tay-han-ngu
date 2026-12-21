# Hướng dẫn cài đặt Sổ Tay Hán Ngữ (PWA + Google Sheets)

Tài liệu này hướng dẫn dùng **Sổ Tay Hán Ngữ** dưới dạng **PWA** trên **Safari / Chrome** (hỗ trợ đầy đủ đọc phát âm **TTS**, micro nhận diện giọng nói và cài ra màn hình chính), đồng thời lưu dữ liệu chính trên **Google Sheets** qua **Google Apps Script** có khóa bảo mật `APP_TOKEN`.

> **Lưu ý bảo mật:** Repo này đang để **Public**. Tuyệt đối **KHÔNG** commit `APP_TOKEN`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, link Google Sheet cá nhân hay Apps Script Web App URL vào GitHub.

---

## ⚡ Cập nhật nhanh từ bản Telegram Mini App cũ (~1 phút)

Nếu bạn đã tạo sẵn Google Sheet và đã Deploy `Code.gs` trước đó: **không cần tạo Sheet mới và không mất dữ liệu cũ**. Chỉ cần làm 4 bước:

1. **Cập nhật code trên Google Apps Script:**
   - Mở file Google Sheet → **Tiện ích mở rộng (Extensions) → Apps Script**.
   - Xóa code cũ trong `Code.gs`, dán đè toàn bộ nội dung mới từ [`apps-script/Code.gs`](./apps-script/Code.gs) → bấm **Lưu (Ctrl+S)**.
2. **Đổi biến bảo mật trong Script Properties:**
   - Vào **Project Settings (⚙️) → Script Properties**.
   - Thêm thuộc tính **`APP_TOKEN`**: tự đặt 1 mật khẩu bí mật (gợi ý 12–20 ký tự ngẫu nhiên).
   - *(Dọn gọn tùy chọn)* Có thể xóa 3 thuộc tính cũ không dùng nữa: `BOT_TOKEN`, `ALLOWED_TELEGRAM_ID`, `MAX_AUTH_AGE_SEC`.
   - Giữ nguyên `DEEPSEEK_API_KEY` / `GEMINI_API_KEY` nếu bạn đang dùng nút ✨ AI.
3. **Cập nhật bản Deploy (giữ nguyên URL cũ):**
   - Bấm **Deploy → Manage deployments → biểu tượng bút chì (Edit) → Version: New version → Deploy**.
   - URL Web App vẫn **y nguyên**, không đổi!
4. **Mở lại app trên trình duyệt:**
   - Mở `https://toitenteo.github.io/so-tay-han-ngu/` bằng **Safari** (iPhone/iPad) hoặc **Chrome** (Android/máy tính) *(khuyên cài lại ra màn hình chính — xem Mục 4)*.
   - Sang tab **Sao lưu** → dán **Apps Script Web App URL** + nhập **`APP_TOKEN`** → bấm **Lưu & Kết nối**.
   - Dữ liệu cũ trên Sheet sẽ tự động tải về ngay!

---

## 1. Cấu trúc Google Sheet (5 tab)

File Google Sheet **Sổ Tay Hán Ngữ - Database** gồm đúng **5 tab** và dòng tiêu đề hàng 1 sau (để trống từ hàng 2 trở đi):

| Tab | Các cột (hàng 1) |
| --- | --- |
| `words` | `id`, `hanzi`, `pinyin`, `meaning`, `mnemonic`, `example`, `level`, `interval`, `nextReview`, `createdAt`, `updatedAt` |
| `checkins` | `date` |
| `journals` | `id`, `hanzi`, `pinyin`, `note`, `date`, `updatedAt` |
| `writeSrs` | `wordId`, `level`, `interval`, `nextReview`, `mistakes`, `updatedAt` |
| `_meta` | `key`, `value`, `updatedAt` |

### Mẹo thêm / sửa từ trực tiếp trên Google Sheet
- **Thêm từ mới trực tiếp trên Sheet:** Chỉ cần gõ `hanzi`, `pinyin`, `meaning` (có thể bỏ trống `id`, `level`, `interval`, `nextReview`, `createdAt`, `updatedAt`). Khi app đồng bộ, backend sẽ tự cấp `id` (`w_sheet_...`) và điền mặc định.
- **Sửa từ trực tiếp trên Sheet:** Sửa nội dung `hanzi`, `pinyin`, `meaning`, `mnemonic`, `example`, `level` — backend tự phát hiện thay đổi qua `rowHashes` trong `_meta` và cập nhật `updatedAt` để đẩy về app.
- **Không sửa tab `_meta` thủ công** (lưu `revision`, `lastSyncedAt`, `tombstones` giúp xóa từ đồng bộ giữa nhiều máy không bị "hồi sinh").

---

## 2. Thiết lập mới từ đầu (nếu chưa có Apps Script)

1. Mở file Google Sheet → **Tiện ích mở rộng (Extensions) → Apps Script**.
2. Xóa code mặc định trong `Code.gs`, dán toàn bộ nội dung [`apps-script/Code.gs`](./apps-script/Code.gs) → bấm **Lưu (Ctrl+S)**.
3. Vào **Cài đặt dự án (⚙️ Project Settings) → Script Properties → Add script property**:

| Property | Bắt buộc | Giá trị |
| --- | --- | --- |
| `APP_TOKEN` | Có | Mật khẩu bí mật tự đặt (dùng khóa đọc/ghi Sheet và proxy AI) |
| `GEMINI_API_KEY` | Không | API Key Google Gemini (để gọi ✨ AI qua backend, không lộ key ở trình duyệt) |
| `GEMINI_MODEL` | Không | Mặc định `gemini-2.0-flash` |
| `DEEPSEEK_API_KEY` | Không | API Key DeepSeek (ưu tiên hoặc dự phòng) |
| `DEEPSEEK_MODEL` | Không | Mặc định `deepseek-chat` |

4. *(Kiểm tra nhanh)* Quay lại **Editor**, chọn hàm `testSetupCheck` rồi bấm **Run** (cấp quyền truy cập Sheet ở lần đầu). Xem **Execution log** xác nhận `tabsReady: true`, `hasAppToken: true`.
5. Bấm **Deploy → New deployment → Web app**:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone` *(bắt buộc để Chrome/Safari gọi được HTTPS endpoint)*
6. Sao chép **Web App URL** dạng `https://script.google.com/macros/s/.../exec`.

### Tại sao để `Who has access: Anyone` vẫn an toàn?
- `doGet` chỉ trả JSON trạng thái (`ok: true`, không chứa dữ liệu).
- Mọi request đọc/ghi/AI đi qua `doPost` đều bắt buộc khớp **`APP_TOKEN`** (so sánh *constant-time*). Người lạ dù có link Web App URL cũng **không đọc/sửa/xóa được Sheet** và **không gọi ké được AI**.
- Toàn bộ API key (`GEMINI_API_KEY`, `DEEPSEEK_API_KEY`) nằm kín trong *Script Properties*, không lưu trên điện thoại hay GitHub.

---

## 3. Kết nối trong ứng dụng PWA

1. Mở `https://toitenteo.github.io/so-tay-han-ngu/`.
2. Sang tab **Sao lưu**:
   - Dán **Apps Script Web App URL**.
   - Nhập **Mã bảo mật (`APP_TOKEN`)** khớp chính xác với Script Properties.
   - Bấm **Lưu & Kết nối**.
3. Bạn chỉ cần nhập **1 lần trên mỗi thiết bị** (điện thoại / máy tính). Từ các lần sau, app tự lưu dữ liệu cục bộ 0ms (`localStorage`) và tự động gom thay đổi đẩy ngầm lên Google Sheet sau ~2,5 giây.

---

## 4. Cài App ra màn hình chính điện thoại (PWA)

- **iPhone / iPad (Safari):** Mở link bằng **Safari** → chạm biểu tượng **Chia sẻ** → chọn **Thêm vào MH chính (Add to Home Screen)** → **Thêm**.
- **Android (Chrome):** Mở link bằng **Chrome** → chạm biểu tượng **⋮** → chọn **Cài đặt ứng dụng** hoặc **Thêm vào màn hình chính**.

> **Lợi ích so với Telegram Mini App:** Hoạt động mượt **TTS (`speechSynthesis`)** đọc phát âm chữ Hán tự động, nhận diện giọng nói micro ổn định hơn, tải/nhập file `.JSON`/`.CSV` không bị WebView chặn.
