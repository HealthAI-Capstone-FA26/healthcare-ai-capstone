import cv2, numpy as np
src = "D:/Learning/Capstone/new_version/healthcare-ai-capstone/backend/test/fixtures/cxr-nih-00027426.png"
img = cv2.imread(src); h, w = img.shape[:2]
f = cv2.FONT_HERSHEY_SIMPLEX
a = img.copy()
cv2.putText(a, "TRAN MINH HOANG  12/03/1961", (int(w*.2), int(h*.5)), f, 0.9, (255,255,255), 2)   # giữa ảnh
cv2.putText(a, "PID 00998877", (int(w*.55), int(h*.3)), f, 0.7, (255,255,255), 2)               # trên phổi
cv2.imwrite("trap_middle.png", a)
b = np.rot90(a.copy(), 1)                                      # chữ dọc (ảnh xoay 90°)
cv2.imwrite("trap_rotated.png", np.ascontiguousarray(b))
c = img.copy(); cv2.putText(c, "BV CHO RAY", (10, 25), f, 0.7, (255,255,255), 2)
cv2.imwrite("trap_corner.png", c)